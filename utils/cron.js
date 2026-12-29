const cron = require('node-cron');
const db = require('../models');
const emailService = require('./email.service');
const birthdayUtil = require('./birthday.util');
const anniversaryUtil = require('./anniversary.util');
const seedBirthdayTemplates = require('./seed_birthday_template');
const seedAnniversaryTemplates = require('./seed_anniversary_template');
const { getAppTimezone } = require('./hierarchy.util');
const timezoneUtil = require('./timezone.util');
const { getActiveUsersForAudit, formatUserName, startCronRun, finishCronRun } = require('./cron_logger');
const { Op } = require('sequelize');

// Live task handles, kept so a schedule change can re-register them without
// restarting the process.
let reminderTask = null;
let birthdayTask = null;
let anniversaryTask = null;
let annualRolloverTask = null;

const stopTask = (task) => {
    if (!task) return;
    try {
        if (typeof task.destroy === 'function') task.destroy();
        else task.stop();
    } catch (err) {
        console.error('[CRON] Failed to stop existing task:', err.message);
    }
};

const runPendingRequestReminders = async (tz = null, { triggerType = 'scheduled' } = {}) => {
    const appTz = tz || await getAppTimezone();
    const Setting = db.settings;
    const logRecord = await startCronRun({
        cronName: 'pending_request_reminder',
        cronLabel: 'Pending Request Reminders',
        triggerType
    });

    const activeUsers = await getActiveUsersForAudit();
    try {
        const enableRemindersSetting = await Setting.findOne({ where: { key: 'enable_pending_request_reminders' } });
        const enableReminders = enableRemindersSetting ? enableRemindersSetting.value === 'true' : true;

        if (!enableReminders) {
            console.log('[CRON] Pending request reminders are disabled in settings. Skipping.');
            const entries = activeUsers.map(u => ({
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'reminder_email',
                status: 'skipped',
                details: 'Pending request reminders are disabled in settings.'
            }));
            await finishCronRun(logRecord, {
                status: 'skipped',
                totalUsers: activeUsers.length,
                skippedCount: activeUsers.length,
                summary: 'Skipped — pending request reminders are disabled in settings.',
                entries
            });
            return { skipped: 'disabled', sentCount: 0, failedCount: 0 };
        }

        const reminderDaysSetting = await Setting.findOne({ where: { key: 'pending_request_reminder_days' } });
        const reminderDays = reminderDaysSetting ? parseInt(reminderDaysSetting.value, 10) || 3 : 3;
        console.log(`[CRON] Running daily reminder for requests pending over ${reminderDays} days...`);

        const LeaveRequest = db.leave_requests;
        const TimeOffRequest = db.time_off_requests;
        const OnDutyLog = db.on_duty_logs;
        const Staff = db.user;

        const targetDate = new Date();
        targetDate.setDate(targetDate.getDate() - reminderDays);

        const [pendingLeaves, pendingTimeOff, pendingOnDuty] = await Promise.all([
            LeaveRequest.findAll({
                where: { status: 'Pending', createdAt: { [Op.lte]: targetDate } },
                include: [{ model: Staff, as: 'user' }]
            }),
            TimeOffRequest.findAll({
                where: { status: 'Pending', createdAt: { [Op.lte]: targetDate } },
                include: [{ model: Staff, as: 'user' }]
            }),
            OnDutyLog.findAll({
                where: { status: 'Pending', end_time: { [Op.ne]: null }, createdAt: { [Op.lte]: targetDate } },
                include: [{ model: Staff, as: 'user' }]
            })
        ]);

        const allRequests = [
            ...pendingLeaves.map(r => ({ type: 'Leave', req: r })),
            ...pendingTimeOff.map(r => ({ type: 'Time Off', req: r })),
            ...pendingOnDuty.map(r => ({ type: 'On Duty', req: r }))
        ];

        const { dateFormat } = await timezoneUtil.getAppSettings();
        const managerOutcomes = new Map(); // staffid -> { sent: [], failed: [], noEmail: [] }
        const ensureOutcome = (id) => {
            if (!managerOutcomes.has(id)) managerOutcomes.set(id, { sent: [], failed: [], noEmail: [] });
            return managerOutcomes.get(id);
        };

        let emailsSent = 0;
        let emailsFailed = 0;

        for (const item of allRequests) {
            const { type, req } = item;
            const user = req.user;
            if (!user || !user.approving_manager_id) continue;

            const manager = await Staff.findByPk(user.approving_manager_id);
            if (!manager) continue;

            const outcome = ensureOutcome(manager.staffid);
            if (!manager.email) {
                outcome.noEmail.push(`${type} (${user.firstname} ${user.lastname})`);
                continue;
            }

            const grandManager = manager.approving_manager_id ? await Staff.findByPk(manager.approving_manager_id) : null;
            const ccEmail = grandManager && grandManager.email ? grandManager.email : null;
            const appliedDate = timezoneUtil.formatDateOnly(req.createdAt, appTz, dateFormat);
            const subject = `Reminder: Pending ${type} request for ${user.firstname} ${user.lastname}`;
            const body = `
                <p>Dear ${manager.firstname},</p>
                <p>This is a reminder that a <strong>${type}</strong> request from ${user.firstname} ${user.lastname} has been pending for over ${reminderDays} days.</p>
                <p>Please log in to the WorkPulse system to approve or reject this request.</p>
                <p>Request Details:</p>
                <ul>
                    <li><strong>Type:</strong> ${type}</li>
                    <li><strong>Date Applied:</strong> ${appliedDate}</li>
                </ul>
            `;

            const res = await emailService.sendEmail(manager.email, subject, body, ccEmail);
            if (res && res.success) {
                emailsSent++;
                outcome.sent.push(`${type} (${user.firstname} ${user.lastname})`);
            } else {
                emailsFailed++;
                outcome.failed.push(`${type} (${user.firstname} ${user.lastname}): ${res?.error || res?.message || 'Send failed'}`);
            }
        }

        let sentCount = 0;
        let failedCount = 0;
        let skippedCount = 0;
        const entries = activeUsers.map(u => {
            const outcome = managerOutcomes.get(u.staffid);
            if (!outcome) {
                skippedCount++;
                return {
                    staff_id: u.staffid,
                    user_name: formatUserName(u),
                    email: u.email || null,
                    action_type: 'reminder_email',
                    status: 'not_sent',
                    details: `No pending requests over ${reminderDays} day(s) awaiting approval.`
                };
            }
            if (outcome.failed.length > 0 && outcome.sent.length === 0) {
                failedCount++;
                return {
                    staff_id: u.staffid,
                    user_name: formatUserName(u),
                    email: u.email || null,
                    action_type: 'reminder_email',
                    status: 'failed',
                    details: `Failed to send ${outcome.failed.length} reminder(s): ${outcome.failed.join('; ')}`
                };
            }
            if (outcome.noEmail.length > 0 && outcome.sent.length === 0) {
                failedCount++;
                return {
                    staff_id: u.staffid,
                    user_name: formatUserName(u),
                    email: null,
                    action_type: 'reminder_email',
                    status: 'not_sent',
                    details: `No email on record for ${outcome.noEmail.length} pending reminder(s): ${outcome.noEmail.join(', ')}`
                };
            }
            sentCount++;
            const parts = [`Sent ${outcome.sent.length} reminder(s): ${outcome.sent.join(', ')}`];
            if (outcome.failed.length > 0) parts.push(`Failed: ${outcome.failed.join('; ')}`);
            return {
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'reminder_email',
                status: 'sent',
                details: parts.join(' | ')
            };
        });

        const finalStatus = emailsFailed > 0 ? (emailsSent > 0 ? 'partial' : 'failed') : 'success';
        await finishCronRun(logRecord, {
            status: finalStatus,
            totalUsers: activeUsers.length,
            sentCount,
            failedCount,
            skippedCount,
            summary: `Evaluated ${allRequests.length} overdue pending request(s) (>${reminderDays} days). Sent ${emailsSent} reminder email(s) to ${sentCount} manager(s)${emailsFailed ? `, ${emailsFailed} failed` : ''}.`,
            metadata: { reminderDays, overdueRequests: allRequests.length, emailsSent, emailsFailed, timezone: appTz },
            entries
        });

        return { overdueRequests: allRequests.length, sentCount, failedCount, emailsSent, emailsFailed };
    } catch (error) {
        console.error('[CRON] Error running daily reminders:', error);
        await finishCronRun(logRecord, {
            status: 'failed',
            totalUsers: activeUsers.length,
            summary: `Failed: ${error.message}`,
            errorMessage: error.message
        });
        throw error;
    }
};

const startPendingRequestReminderCron = async () => {
    const Setting = db.settings;
    try {
        stopTask(reminderTask);
        reminderTask = null;

        const scheduleSetting = await Setting.findOne({ where: { key: 'pending_request_reminder_schedule' } });
        const schedulePattern = scheduleSetting && scheduleSetting.value ? scheduleSetting.value : '0 8 * * *';
        const tz = await getAppTimezone();

        if (!cron.validate(schedulePattern)) {
            console.error(`[CRON] Invalid reminder cron expression "${schedulePattern}". Reminder job not scheduled.`);
            return;
        }

        console.log(`[CRON] Starting daily reminder cron job with schedule: ${schedulePattern} (timezone: ${tz})`);

        reminderTask = cron.schedule(schedulePattern, async () => {
            console.log('[CRON] Checking daily reminder configuration...');
            try {
                await runPendingRequestReminders(tz, { triggerType: 'scheduled' });
            } catch (error) {
                console.error('[CRON] Error running daily reminders:', error);
            }
        }, { timezone: tz });
    } catch (err) {
        console.error('Failed to start pending request reminder cron:', err);
    }
};

const runBirthdayNotifications = async (tz = null, { triggerType = 'scheduled' } = {}) => {
    const appTz = tz || await getAppTimezone();
    const Setting = db.settings;
    const logRecord = await startCronRun({
        cronName: 'birthday_notifications',
        cronLabel: 'Birthday Notifications & Wishes',
        triggerType
    });

    const activeUsers = await getActiveUsersForAudit();
    try {
        const enableSetting = await Setting.findOne({ where: { key: 'enable_birthday_notifications' } });
        const enabled = enableSetting ? enableSetting.value === 'true' : true;

        if (!enabled) {
            console.log('[CRON] Birthday notifications are disabled in settings. Skipping.');
            const entries = activeUsers.map(u => ({
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'birthday_check',
                status: 'skipped',
                details: 'Birthday notifications are disabled in settings.'
            }));
            await finishCronRun(logRecord, {
                status: 'skipped',
                totalUsers: activeUsers.length,
                skippedCount: activeUsers.length,
                summary: 'Skipped — birthday notifications are disabled in settings.',
                entries
            });
            return { skipped: 'disabled', wishesSent: 0, digestsSent: 0 };
        }

        const todayLabel = birthdayUtil.getTodayLongLabel(appTz);
        const todayDate = birthdayUtil.getTodayDateString(appTz);
        const birthdays = await birthdayUtil.getTodaysBirthdays(appTz);

        if (birthdays.length === 0) {
            console.log(`[CRON] No staff birthdays on ${todayLabel}. Skipping.`);
            const entries = activeUsers.map(u => ({
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'birthday_check',
                status: 'not_sent',
                details: `No birthdays on ${todayLabel}.`
            }));
            await finishCronRun(logRecord, {
                status: 'skipped',
                totalUsers: activeUsers.length,
                skippedCount: activeUsers.length,
                summary: `No staff birthdays on ${todayLabel}.`,
                metadata: { date: todayDate, celebrants: 0, timezone: appTz },
                entries
            });
            return { skipped: 'no_birthdays', wishesSent: 0, digestsSent: 0 };
        }

        const wishSetting = await Setting.findOne({ where: { key: 'enable_birthday_wish_emails' } });
        const wishesEnabled = wishSetting ? wishSetting.value === 'true' : true;
        let wishesSent = 0;
        let wishesFailed = 0;
        const celebrantMap = new Map();

        for (const person of birthdays) {
            const staffId = person.staffid || person.id;
            if (!wishesEnabled) {
                celebrantMap.set(staffId, { status: 'skipped', details: 'Birthday wish emails disabled in settings.' });
                continue;
            }
            const outcome = await birthdayUtil.sendBirthdayWish(person, {
                dateStr: todayDate,
                dateLabel: todayLabel,
                source: 'cron'
            });

            if (outcome.outcome === 'sent') {
                wishesSent++;
                celebrantMap.set(staffId, { status: 'sent', details: 'Birthday wish email sent.' });
            } else if (outcome.outcome === 'inactive') {
                celebrantMap.set(staffId, { status: 'skipped', details: 'Employee is inactive.' });
            } else if (outcome.outcome === 'no_email') {
                celebrantMap.set(staffId, { status: 'not_sent', details: 'No email on record.' });
            } else if (outcome.outcome === 'already_sent') {
                celebrantMap.set(staffId, { status: 'skipped', details: 'Birthday wish already sent today.' });
            } else {
                wishesFailed++;
                celebrantMap.set(staffId, { status: 'failed', details: `Wish failed: ${outcome.error || 'Unknown error'}` });
            }
        }

        const recipients = await birthdayUtil.getBirthdayDigestRecipients();
        const subject = birthdays.length === 1
            ? `🎂 Birthday Today: ${birthdays[0].name}`
            : `🎂 ${birthdays.length} Birthdays Today`;

        let digestsSent = 0;
        let digestsFailed = 0;
        const digestMap = new Map();

        for (const recipient of recipients) {
            const body = birthdayUtil.buildBirthdayEmailBody(birthdays, recipient, todayLabel);
            const result = await emailService.sendEmail(
                recipient.email,
                subject,
                body,
                recipient.secondary_email || null
            );
            const staffId = recipient.staffid || recipient.id;
            if (result.success) {
                digestsSent++;
                digestMap.set(staffId, { status: 'sent', details: `Birthday digest sent (${birthdays.length} celebrant(s)).` });
            } else {
                digestsFailed++;
                digestMap.set(staffId, { status: 'failed', details: `Digest failed: ${result.error || result.message || 'Unknown error'}` });
            }
        }

        let sentCount = 0;
        let failedCount = 0;
        let skippedCount = 0;
        const entries = activeUsers.map(u => {
            const wish = celebrantMap.get(u.staffid);
            const digest = digestMap.get(u.staffid);

            if (wish || digest) {
                const detailsParts = [];
                let status = 'not_sent';
                let actionType = wish ? 'birthday_wish' : 'birthday_digest';

                if (wish) detailsParts.push(wish.details);
                if (digest) detailsParts.push(digest.details);

                if (wish?.status === 'sent' || digest?.status === 'sent') {
                    status = 'sent';
                    sentCount++;
                } else if (wish?.status === 'failed' || digest?.status === 'failed') {
                    status = 'failed';
                    failedCount++;
                } else if (wish?.status === 'skipped') {
                    status = 'skipped';
                    skippedCount++;
                } else {
                    skippedCount++;
                }

                return {
                    staff_id: u.staffid,
                    user_name: formatUserName(u),
                    email: u.email || null,
                    action_type: actionType,
                    status,
                    details: detailsParts.join(' | ')
                };
            }

            skippedCount++;
            return {
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'birthday_check',
                status: 'not_sent',
                details: 'Not their birthday today and not in digest recipient roles.'
            };
        });

        const totalFailed = wishesFailed + digestsFailed;
        const finalStatus = totalFailed > 0 ? ((wishesSent + digestsSent) > 0 ? 'partial' : 'failed') : 'success';
        await finishCronRun(logRecord, {
            status: finalStatus,
            totalUsers: activeUsers.length,
            sentCount,
            failedCount,
            skippedCount,
            summary: `${birthdays.length} birthday(s) on ${todayLabel}. Sent ${wishesSent} wish(es) and ${digestsSent} digest(s)${totalFailed ? `, ${totalFailed} failed` : ''}.`,
            metadata: { date: todayDate, celebrants: birthdays.length, wishesSent, wishesFailed, digestsSent, digestsFailed, timezone: appTz },
            entries
        });

        return { wishesSent, digestsSent };
    } catch (error) {
        console.error('[CRON] Error running birthday notifications:', error);
        await finishCronRun(logRecord, {
            status: 'failed',
            totalUsers: activeUsers.length,
            summary: `Failed: ${error.message}`,
            errorMessage: error.message
        });
        throw error;
    }
};

const startBirthdayNotificationCron = async () => {
    try {
        const Setting = db.settings;

        stopTask(birthdayTask);
        birthdayTask = null;

        await seedBirthdayTemplates();

        const scheduleSetting = await Setting.findOne({ where: { key: 'birthday_notification_schedule' } });
        const schedulePattern = scheduleSetting && scheduleSetting.value ? scheduleSetting.value : '0 8 * * *';
        const tz = await getAppTimezone();

        if (!cron.validate(schedulePattern)) {
            console.error(`[CRON] Invalid birthday cron expression "${schedulePattern}". Birthday job not scheduled.`);
            return;
        }

        birthdayTask = cron.schedule(schedulePattern, async () => {
            console.log('[CRON] Checking birthday notification configuration...');
            try {
                await runBirthdayNotifications(tz, { triggerType: 'scheduled' });
            } catch (error) {
                console.error('[CRON] Error running birthday notifications:', error);
            }
        }, { timezone: tz });

        const nextRun = typeof birthdayTask.getNextRun === 'function' ? birthdayTask.getNextRun() : null;
        console.log(
            `[CRON] Starting birthday notification cron job with schedule: ${schedulePattern} (timezone: ${tz})` +
            (nextRun ? ` — next run ${nextRun.toISOString()}` : '')
        );
    } catch (err) {
        console.error('Failed to start birthday notification cron:', err);
    }
};

const runAnniversaryNotifications = async (tz = null, { triggerType = 'scheduled' } = {}) => {
    const appTz = tz || await getAppTimezone();
    const Setting = db.settings;
    const logRecord = await startCronRun({
        cronName: 'anniversary_notifications',
        cronLabel: 'Work Anniversary Notifications & Wishes',
        triggerType
    });

    const activeUsers = await getActiveUsersForAudit();
    try {
        const enableSetting = await Setting.findOne({ where: { key: 'enable_anniversary_notifications' } });
        const enabled = enableSetting ? enableSetting.value === 'true' : true;

        if (!enabled) {
            console.log('[CRON] Anniversary notifications are disabled in settings. Skipping.');
            const entries = activeUsers.map(u => ({
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'anniversary_check',
                status: 'skipped',
                details: 'Work anniversary notifications are disabled in settings.'
            }));
            await finishCronRun(logRecord, {
                status: 'skipped',
                totalUsers: activeUsers.length,
                skippedCount: activeUsers.length,
                summary: 'Skipped — work anniversary notifications are disabled in settings.',
                entries
            });
            return { skipped: 'disabled', wishesSent: 0, digestsSent: 0 };
        }

        const todayLabel = anniversaryUtil.getTodayLongLabel(appTz);
        const todayDate = anniversaryUtil.getTodayDateString(appTz);
        const anniversaries = await anniversaryUtil.getTodaysAnniversaries(appTz);

        if (anniversaries.length === 0) {
            console.log(`[CRON] No staff work anniversaries on ${todayLabel}. Skipping.`);
            const entries = activeUsers.map(u => ({
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'anniversary_check',
                status: 'not_sent',
                details: `No work anniversaries on ${todayLabel}.`
            }));
            await finishCronRun(logRecord, {
                status: 'skipped',
                totalUsers: activeUsers.length,
                skippedCount: activeUsers.length,
                summary: `No staff work anniversaries on ${todayLabel}.`,
                metadata: { date: todayDate, celebrants: 0, timezone: appTz },
                entries
            });
            return { skipped: 'no_anniversaries', wishesSent: 0, digestsSent: 0 };
        }

        const wishSetting = await Setting.findOne({ where: { key: 'enable_anniversary_wish_emails' } });
        const wishesEnabled = wishSetting ? wishSetting.value === 'true' : true;
        let wishesSent = 0;
        let wishesFailed = 0;
        const celebrantMap = new Map();

        for (const person of anniversaries) {
            const staffId = person.staffid || person.id;
            if (!wishesEnabled) {
                celebrantMap.set(staffId, { status: 'skipped', details: 'Anniversary wish emails disabled in settings.' });
                continue;
            }
            const outcome = await anniversaryUtil.sendAnniversaryWish(person, {
                dateStr: todayDate,
                dateLabel: todayLabel,
                source: 'cron'
            });

            if (outcome.outcome === 'sent') {
                wishesSent++;
                celebrantMap.set(staffId, { status: 'sent', details: 'Work anniversary wish email sent.' });
            } else if (outcome.outcome === 'inactive') {
                celebrantMap.set(staffId, { status: 'skipped', details: 'Employee is inactive.' });
            } else if (outcome.outcome === 'no_email') {
                celebrantMap.set(staffId, { status: 'not_sent', details: 'No email on record.' });
            } else if (outcome.outcome === 'already_sent') {
                celebrantMap.set(staffId, { status: 'skipped', details: 'Work anniversary wish already sent today.' });
            } else {
                wishesFailed++;
                celebrantMap.set(staffId, { status: 'failed', details: `Wish failed: ${outcome.error || 'Unknown error'}` });
            }
        }

        const recipients = await anniversaryUtil.getAnniversaryDigestRecipients();
        const subject = anniversaries.length === 1
            ? `🌟 Work Anniversary Today: ${anniversaries[0].name}`
            : `🌟 ${anniversaries.length} Work Anniversaries Today`;

        let digestsSent = 0;
        let digestsFailed = 0;
        const digestMap = new Map();

        for (const recipient of recipients) {
            const body = anniversaryUtil.buildAnniversaryEmailBody(anniversaries, recipient, todayLabel);
            const result = await emailService.sendEmail(
                recipient.email,
                subject,
                body,
                recipient.secondary_email || null
            );
            const staffId = recipient.staffid || recipient.id;
            if (result.success) {
                digestsSent++;
                digestMap.set(staffId, { status: 'sent', details: `Anniversary digest sent (${anniversaries.length} celebrant(s)).` });
            } else {
                digestsFailed++;
                digestMap.set(staffId, { status: 'failed', details: `Digest failed: ${result.error || result.message || 'Unknown error'}` });
            }
        }

        let sentCount = 0;
        let failedCount = 0;
        let skippedCount = 0;
        const entries = activeUsers.map(u => {
            const wish = celebrantMap.get(u.staffid);
            const digest = digestMap.get(u.staffid);

            if (wish || digest) {
                const detailsParts = [];
                let status = 'not_sent';
                let actionType = wish ? 'anniversary_wish' : 'anniversary_digest';

                if (wish) detailsParts.push(wish.details);
                if (digest) detailsParts.push(digest.details);

                if (wish?.status === 'sent' || digest?.status === 'sent') {
                    status = 'sent';
                    sentCount++;
                } else if (wish?.status === 'failed' || digest?.status === 'failed') {
                    status = 'failed';
                    failedCount++;
                } else if (wish?.status === 'skipped') {
                    status = 'skipped';
                    skippedCount++;
                } else {
                    skippedCount++;
                }

                return {
                    staff_id: u.staffid,
                    user_name: formatUserName(u),
                    email: u.email || null,
                    action_type: actionType,
                    status,
                    details: detailsParts.join(' | ')
                };
            }

            skippedCount++;
            return {
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'anniversary_check',
                status: 'not_sent',
                details: 'Not their work anniversary today and not in digest recipient roles.'
            };
        });

        const totalFailed = wishesFailed + digestsFailed;
        const finalStatus = totalFailed > 0 ? ((wishesSent + digestsSent) > 0 ? 'partial' : 'failed') : 'success';
        await finishCronRun(logRecord, {
            status: finalStatus,
            totalUsers: activeUsers.length,
            sentCount,
            failedCount,
            skippedCount,
            summary: `${anniversaries.length} work anniversary(s) on ${todayLabel}. Sent ${wishesSent} wish(es) and ${digestsSent} digest(s)${totalFailed ? `, ${totalFailed} failed` : ''}.`,
            metadata: { date: todayDate, celebrants: anniversaries.length, wishesSent, wishesFailed, digestsSent, digestsFailed, timezone: appTz },
            entries
        });

        return { wishesSent, digestsSent };
    } catch (error) {
        console.error('[CRON] Error running anniversary notifications:', error);
        await finishCronRun(logRecord, {
            status: 'failed',
            totalUsers: activeUsers.length,
            summary: `Failed: ${error.message}`,
            errorMessage: error.message
        });
        throw error;
    }
};

const startAnniversaryNotificationCron = async () => {
    try {
        const Setting = db.settings;

        stopTask(anniversaryTask);
        anniversaryTask = null;

        await seedAnniversaryTemplates();

        const scheduleSetting = await Setting.findOne({ where: { key: 'anniversary_notification_schedule' } });
        const schedulePattern = scheduleSetting && scheduleSetting.value ? scheduleSetting.value : '0 8 * * *';
        const tz = await getAppTimezone();

        if (!cron.validate(schedulePattern)) {
            console.error(`[CRON] Invalid anniversary cron expression "${schedulePattern}". Anniversary job not scheduled.`);
            return;
        }

        anniversaryTask = cron.schedule(schedulePattern, async () => {
            console.log('[CRON] Checking anniversary notification configuration...');
            try {
                await runAnniversaryNotifications(tz, { triggerType: 'scheduled' });
            } catch (error) {
                console.error('[CRON] Error running anniversary notifications:', error);
            }
        }, { timezone: tz });

        const nextRun = typeof anniversaryTask.getNextRun === 'function' ? anniversaryTask.getNextRun() : null;
        console.log(
            `[CRON] Starting anniversary notification cron job with schedule: ${schedulePattern} (timezone: ${tz})` +
            (nextRun ? ` — next run ${nextRun.toISOString()}` : '')
        );
    } catch (err) {
        console.error('Failed to start anniversary notification cron:', err);
    }
};

const runAnnualYearRollover = async (tz = null, options = {}) => {
    const { targetYear = null, force = false, triggerType = 'scheduled' } = options;
    const appTz = tz || await getAppTimezone();
    const todayStr = timezoneUtil.getDateInTimezone(new Date(), appTz);
    const newYear = targetYear ? parseInt(targetYear, 10) : parseInt(String(todayStr).split('-')[0], 10);
    const prevYear = newYear - 1;

    const Setting = db.settings;
    const UserLeaveType = db.user_leave_types;
    const Staff = db.user;
    const Holiday = db.holidays;

    const logRecord = await startCronRun({
        cronName: 'annual_year_rollover',
        cronLabel: 'Annual Year Rollover & New Year Wishes',
        triggerType,
        metadata: { year: newYear, prevYear, timezone: appTz }
    });

    try {
        // Idempotency guard so rollover only runs once per calendar year
        const [marker] = await Setting.findOrCreate({
            where: { key: 'last_year_rollover_year' },
            defaults: {
                key: 'last_year_rollover_year',
                value: '',
                description: 'Tracks the last calendar year for which the Jan 1 annual rollover job ran',
                category: 'system',
                data_type: 'string',
                is_public: false,
                display_order: 99
            }
        });

        if (!force && String(marker.value) === String(newYear)) {
            console.log(`[CRON] Annual rollover for ${newYear} already completed. Skipping.`);
            if (logRecord) {
                await finishCronRun(logRecord, {
                    status: 'skipped',
                    summary: `Already completed for ${newYear} (last run: ${marker.value}).`
                });
            }
            return { skipped: true, year: newYear, lastRunYear: marker.value };
        }

        console.log(`[CRON] Running annual year rollover for ${prevYear} -> ${newYear} (no carry-forward)...`);

        // 1. Rollover leave quotas for all active staff (no carry-forward per company policy)
        const LeaveType = db.leave_types;
        const allLeaveTypes = await LeaveType.findAll({ attributes: ['id', 'name'], raw: true });
        const casualLeaveType = allLeaveTypes.find(lt => (lt.name || '').trim().toLowerCase() === 'casual leave');
        const sickLeaveType = allLeaveTypes.find(lt => (lt.name || '').trim().toLowerCase() === 'sick leave');

        const ANNUAL_QUOTAS = [];
        if (casualLeaveType) ANNUAL_QUOTAS.push({ leave_type_id: casualLeaveType.id, name: casualLeaveType.name, days_allowed: 6 });
        if (sickLeaveType) ANNUAL_QUOTAS.push({ leave_type_id: sickLeaveType.id, name: sickLeaveType.name, days_allowed: 6 });

        const activeUsers = await Staff.findAll({
            where: { active: 1 },
            attributes: ['staffid', 'email', 'firstname', 'lastname'],
            order: [['firstname', 'ASC'], ['lastname', 'ASC']],
            raw: true
        });
        const activeIds = activeUsers.map(u => u.staffid);
        let resetCount = 0;
        let quotaUpdatedCount = 0;
        let quotaCreatedCount = 0;

        if (activeIds.length > 0) {
            const [affected] = await UserLeaveType.update(
                { days_used: 0 },
                { where: { user_id: { [Op.in]: activeIds } } }
            );
            resetCount = affected || 0;

            for (const staffId of activeIds) {
                for (const quota of ANNUAL_QUOTAS) {
                    const [record, created] = await UserLeaveType.findOrCreate({
                        where: { user_id: staffId, leave_type_id: quota.leave_type_id },
                        defaults: {
                            user_id: staffId,
                            leave_type_id: quota.leave_type_id,
                            days_allowed: quota.days_allowed,
                            days_used: 0
                        }
                    });
                    if (created) {
                        quotaCreatedCount++;
                    } else {
                        await record.update({ days_allowed: quota.days_allowed, days_used: 0 });
                        quotaUpdatedCount++;
                    }
                }
            }
        }

        // 2. Read-only count of holidays already configured for the new year (no automatic rollover)
        const newYearHolidayCount = await Holiday.count({
            where: {
                status: 1,
                holiday_date: { [Op.between]: [`${newYear}-01-01`, `${newYear}-12-31`] }
            }
        });

        // 3. Send Happy New Year email to all active employees using the Email Settings template
        const { NEW_YEAR_SLUG, newYearWishBody } = require('./seed_new_year_template');
        const emailResultByStaff = new Map();
        let sentCount = 0;
        let failedCount = 0;
        let skippedCount = 0;

        const seenEmails = new Set();
        for (const u of activeUsers) {
            const cleanEmail = (u.email || '').trim();
            if (!cleanEmail) {
                skippedCount++;
                emailResultByStaff.set(u.staffid, {
                    status: 'not_sent',
                    details: 'Leave rollover applied (CL: 6, SL: 6). Email not sent — no email on record.'
                });
                continue;
            }
            const lower = cleanEmail.toLowerCase();
            if (seenEmails.has(lower)) {
                skippedCount++;
                emailResultByStaff.set(u.staffid, {
                    status: 'skipped',
                    details: 'Leave rollover applied (CL: 6, SL: 6). Duplicate email address already sent.'
                });
                continue;
            }
            seenEmails.add(lower);

            const firstName = (u.firstname || '').trim() || 'Team';
            const fullName = [u.firstname, u.lastname].filter(Boolean).join(' ').trim() || 'Team';
            const variables = { year: String(newYear), employee_name: fullName, first_name: firstName };

            let sent = await emailService.sendTemplateEmail(cleanEmail, NEW_YEAR_SLUG, variables);
            if (!sent?.success && sent?.message === 'Template not found') {
                const fallbackHtml = newYearWishBody
                    .replace(/\{\{year\}\}/g, variables.year)
                    .replace(/\{\{employee_name\}\}/g, variables.employee_name)
                    .replace(/\{\{first_name\}\}/g, variables.first_name);
                sent = await emailService.sendEmail(
                    cleanEmail,
                    `Happy New Year ${newYear}! Warm Wishes from Team WorkPulse`,
                    fallbackHtml
                );
            }

            if (sent?.success) {
                sentCount++;
                emailResultByStaff.set(u.staffid, {
                    status: 'sent',
                    details: `Leave rollover applied (CL: 6, SL: 6) and Happy New Year ${newYear} email sent.`
                });
            } else {
                failedCount++;
                emailResultByStaff.set(u.staffid, {
                    status: 'failed',
                    details: `Leave rollover applied (CL: 6, SL: 6). Email failed: ${sent?.error || sent?.message || 'Unknown error'}`
                });
            }
        }

        // 4. Record completion marker
        await marker.update({ value: String(newYear) });
        console.log(`[CRON] Annual rollover for ${newYear} completed (reset ${resetCount} records, ${newYearHolidayCount} holidays found).`);

        const entries = activeUsers.map(u => {
            const info = emailResultByStaff.get(u.staffid) || { status: 'not_sent', details: 'Leave rollover applied.' };
            return {
                staff_id: u.staffid,
                user_name: formatUserName(u),
                email: u.email || null,
                action_type: 'new_year_rollover',
                status: info.status,
                details: info.details
            };
        });

        const finalStatus = failedCount > 0 ? (sentCount > 0 ? 'partial' : 'failed') : 'success';
        await finishCronRun(logRecord, {
            status: finalStatus,
            totalUsers: activeUsers.length,
            sentCount,
            failedCount,
            skippedCount,
            summary: `Rolled over ${newYear} quotas (CL: 6, SL: 6) for ${activeIds.length} active staff (${quotaUpdatedCount} updated, ${quotaCreatedCount} created). Emails: ${sentCount} sent${failedCount ? `, ${failedCount} failed` : ''}.`,
            metadata: {
                year: newYear,
                activeStaff: activeIds.length,
                resetCount,
                quotaUpdatedCount,
                quotaCreatedCount,
                newYearHolidayCount,
                timezone: appTz
            },
            entries
        });

        return {
            skipped: false,
            year: newYear,
            activeStaff: activeIds.length,
            resetCount,
            quotaUpdatedCount,
            quotaCreatedCount,
            quotasApplied: ANNUAL_QUOTAS.map(q => ({ name: q.name, days_allowed: q.days_allowed })),
            newYearHolidayCount
        };
    } catch (error) {
        console.error('[CRON] Error running annual year rollover:', error);
        if (logRecord) {
            await finishCronRun(logRecord, {
                status: 'failed',
                summary: `Failed: ${error.message}`,
                errorMessage: error.message
            });
        }
        throw error;
    }
};

const startAnnualYearRolloverCron = async () => {
    try {
        stopTask(annualRolloverTask);
        annualRolloverTask = null;

        const tz = await getAppTimezone();
        const schedulePattern = '0 0 1 1 *'; // Midnight on Jan 1 every year

        annualRolloverTask = cron.schedule(schedulePattern, async () => {
            console.log('[CRON] Running scheduled Jan 1 annual year rollover...');
            try {
                await runAnnualYearRollover(tz, { triggerType: 'scheduled' });
            } catch (error) {
                console.error('[CRON] Error running annual year rollover:', error);
            }
        }, { timezone: tz });

        console.log(`[CRON] Starting annual year rollover cron job with schedule: ${schedulePattern} (timezone: ${tz})`);
    } catch (err) {
        console.error('Failed to start annual year rollover cron:', err);
    }
};

// Settings that change when a job runs. Saving one of these re-registers the
// affected job immediately, so a schedule change does not need a restart.
const CRON_SETTING_KEYS = {
    pending_request_reminder_schedule: ['reminder'],
    birthday_notification_schedule: ['birthday'],
    anniversary_notification_schedule: ['anniversary'],
    application_timezone: ['reminder', 'birthday', 'anniversary', 'annualRollover']
};

/**
 * Re-register the cron jobs affected by a settings change.
 * Returns true when the key was schedule-related and a reload happened.
 */
const reloadCronForSetting = async (key) => {
    const targets = CRON_SETTING_KEYS[key];
    if (!targets) return false;

    console.log(`[CRON] Setting "${key}" changed — reloading: ${targets.join(', ')}`);

    if (targets.includes('reminder')) await startPendingRequestReminderCron();
    if (targets.includes('birthday')) await startBirthdayNotificationCron();
    if (targets.includes('anniversary')) await startAnniversaryNotificationCron();
    if (targets.includes('annualRollover')) await startAnnualYearRolloverCron();

    return true;
};

const startCronJobs = () => {
    startPendingRequestReminderCron();
    startBirthdayNotificationCron();
    startAnniversaryNotificationCron();
    startAnnualYearRolloverCron();
};

module.exports = {
    startCronJobs,
    runPendingRequestReminders,
    runAnnualYearRollover,
    startPendingRequestReminderCron,
    startBirthdayNotificationCron,
    startAnniversaryNotificationCron,
    reloadCronForSetting,
    runBirthdayNotifications,
    runAnniversaryNotifications
};
