const db = require('../models');

const getActiveUsersForAudit = async () => {
    const Staff = db.user;
    return Staff.findAll({
        where: { active: 1 },
        attributes: ['staffid', 'firstname', 'lastname', 'email'],
        order: [['firstname', 'ASC'], ['lastname', 'ASC']],
        raw: true
    });
};

const formatUserName = (u) => {
    if (!u) return 'Unknown User';
    return [u.firstname, u.lastname].filter(Boolean).join(' ').trim() || `Staff #${u.staffid}`;
};

const startCronRun = async ({ cronName, cronLabel, triggerType = 'scheduled', metadata = null }) => {
    try {
        const CronJobLog = db.cron_job_logs;
        if (!CronJobLog) return null;
        return await CronJobLog.create({
            cron_name: cronName,
            cron_label: cronLabel,
            trigger_type: triggerType,
            status: 'running',
            started_at: new Date(),
            metadata
        });
    } catch (err) {
        console.error(`[CRON LOGGER] Failed to create audit log for ${cronName}:`, err.message);
        return null;
    }
};

const finishCronRun = async (logRecord, {
    status = 'success',
    totalUsers = 0,
    sentCount = 0,
    failedCount = 0,
    skippedCount = 0,
    summary = '',
    metadata = undefined,
    errorMessage = null,
    entries = []
} = {}) => {
    if (!logRecord) return null;
    try {
        const CronJobLogEntry = db.cron_job_log_entries;
        const completedAt = new Date();
        const startedMs = logRecord.started_at ? new Date(logRecord.started_at).getTime() : completedAt.getTime();
        const durationMs = Math.max(0, completedAt.getTime() - startedMs);

        if (CronJobLogEntry && Array.isArray(entries) && entries.length > 0) {
            const payload = entries.map(e => ({
                cron_log_id: logRecord.id,
                staff_id: e.staff_id || null,
                user_name: e.user_name || 'Unknown User',
                email: e.email || null,
                action_type: e.action_type || 'general',
                status: e.status || 'not_sent',
                details: e.details || null
            }));
            await CronJobLogEntry.bulkCreate(payload);
        }

        const updatePayload = {
            status,
            completed_at: completedAt,
            duration_ms: durationMs,
            total_users: totalUsers,
            sent_count: sentCount,
            failed_count: failedCount,
            skipped_count: skippedCount,
            summary,
            error_message: errorMessage
        };
        if (metadata !== undefined) updatePayload.metadata = metadata;

        await logRecord.update(updatePayload);
        return logRecord;
    } catch (err) {
        console.error(`[CRON LOGGER] Failed to finalize audit log #${logRecord?.id}:`, err.message);
        return null;
    }
};

module.exports = {
    getActiveUsersForAudit,
    formatUserName,
    startCronRun,
    finishCronRun
};
