const db = require("../models");
const LeaveRequest = db.leave_requests;
const LeaveType = db.leave_types;
const OnDutyLog = db.on_duty_logs;
const TimeOffRequest = db.time_off_requests; // Add this
const AttendanceLog = db.attendance_logs;
const Staff = db.user;
const { Op } = require("sequelize");
const { logActivity, getClientIp, getUserAgent } = require("../utils/activity.logger");
const emailService = require("../utils/email.service");
const hierarchyUtil = require("../utils/hierarchy.util");
const Setting = db.settings;
const {
    isDateHoliday,
    getActiveHolidaysMap,
    getActiveHolidaysSetForYear,
    calculateWorkingDays,
    toDateString
} = require("../utils/holiday.helper");
const { checkLeaveConflict } = require("../utils/eventOverlap.util");
const { getDateInTimezone } = require("../utils/timezone.util");

const clampRangeToYear = (startVal, endVal, yearStartStr, yearEndStr) => {
    const s = toDateString(startVal);
    const e = toDateString(endVal);
    if (!s || !e) return null;
    const clampedStart = s < yearStartStr ? yearStartStr : s;
    const clampedEnd = e > yearEndStr ? yearEndStr : e;
    if (clampedStart > clampedEnd) return null;
    return [clampedStart, clampedEnd];
};

// Helper to get application timezone
const getAppTimezone = async () => {
    try {
        const tzSetting = await Setting.findOne({ where: { key: 'application_timezone' } });
        return tzSetting ? tzSetting.value : 'Asia/Kolkata';
    } catch (e) {
        return 'Asia/Kolkata';
    }
};

// Helper to get application time format
const getAppTimeFormat = async () => {
    try {
        const tfSetting = await Setting.findOne({ where: { key: 'application_time_format' } });
        return tfSetting ? tfSetting.value : '12h';
    } catch (e) {
        return '12h';
    }
};

// Helper to format Date in app timezone as YYYY-MM-DD HH:mm:ss
const formatDateInTimezone = (dateObj, tz) => {
    if (!dateObj) return null;
    try {
        const formatter = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
            hourCycle: 'h23'
        });
        const parts = formatter.formatToParts(new Date(dateObj));
        const p = {};
        parts.forEach(part => { p[part.type] = part.value; });
        const safeHour = String(parseInt(p.hour, 10) % 24).padStart(2, '0');
        return `${p.year}-${p.month}-${p.day} ${safeHour}:${p.minute}:${p.second}`;
    } catch (e) {
        return String(dateObj);
    }
};


// Helper to calculate days excluding Sundays and active company holidays
const calculateLeaveDays = (startDate, endDate, holidaysSetOrMap = new Set()) => {
    return calculateWorkingDays(startDate, endDate, holidaysSetOrMap);
};

// Apply for a Leave
exports.applyLeave = async (req, res) => {
    try {
        const { leave_type, start_date, end_date, reason, is_half_day } = req.body;

        if (!leave_type || !start_date || !end_date) {
            return res.status(400).send({ message: "Leave type, start date, and end date are required!" });
        }

        const startDateStr = toDateString(start_date);
        const endDateStr = toDateString(end_date);

        // Validate that start/end dates do not fall on a Sunday
        const parseDateParts = (d) => { const p = String(d).split('T')[0].split('-'); return new Date(parseInt(p[0]), parseInt(p[1]) - 1, parseInt(p[2])); };
        const startDay = parseDateParts(start_date);
        const endDay = parseDateParts(end_date);
        if (startDay.getDay() === 0) {
            return res.status(400).send({ message: "Start date cannot be a Sunday." });
        }
        if (endDay.getDay() === 0) {
            return res.status(400).send({ message: "End date cannot be a Sunday." });
        }

        // Validate that start/end dates do not fall on an active company holiday
        const startHoliday = await isDateHoliday(startDateStr);
        if (startHoliday.isHoliday) {
            return res.status(400).send({ message: `Start date cannot be a company holiday (${startHoliday.holidayName}).` });
        }
        const endHoliday = await isDateHoliday(endDateStr);
        if (endHoliday.isHoliday) {
            return res.status(400).send({ message: `End date cannot be a company holiday (${endHoliday.holidayName}).` });
        }

        // Validate past date restriction for leave applications
        const pastDaysSetting = await Setting.findOne({ where: { key: 'leave_past_days_allowed' } });
        const pastDaysAllowed = pastDaysSetting ? parseInt(pastDaysSetting.value) || 0 : 0;
        const tz = await getAppTimezone();
        // Use formatToParts to reliably extract date parts regardless of Node.js locale/ICU build
        const todayParts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(new Date()).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
        const ty = parseInt(todayParts.year), tm = parseInt(todayParts.month), td = parseInt(todayParts.day);
        // Walk back N working days (Sundays and company holidays not counted)
        const cursor = new Date(ty, tm - 1, td);
        let workingDaysBack = 0;
        while (workingDaysBack < pastDaysAllowed) {
            cursor.setDate(cursor.getDate() - 1);
            const cDateStr = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
            const hol = await isDateHoliday(cDateStr);
            if (cursor.getDay() !== 0 && !hol.isHoliday) {
                workingDaysBack++;
            }
        }
        const minDateStr = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
        if (startDateStr < minDateStr) {
            return res.status(400).send({ message: `Leave cannot be applied for dates more than ${pastDaysAllowed} working day(s) in the past.` });
        }

        // --- Validate Leave Balance ---
        // 1. Check if leave type is assigned to user in user_leave_types
        const UserLeaveType = db.user_leave_types;
        const userLeaveType = await UserLeaveType.findOne({
            where: { user_id: req.userId },
            include: [{ model: LeaveType, as: 'leave_type', where: { name: leave_type } }]
        });

        // Skip check for "Loss of Pay"
        const isLossOfPay = leave_type.toLowerCase().includes('loss of pay');

        if (!isLossOfPay) {
            if (!userLeaveType) {
                return res.status(400).send({ message: `Leave type '${leave_type}' is not assigned to you. Please contact admin.` });
            }
            const allowedDays = userLeaveType.days_allowed || 0;
            const holidaysMap = await getActiveHolidaysMap(start_date, end_date);
            let requestedDays = calculateLeaveDays(start_date, end_date, holidaysMap);
            if (is_half_day && requestedDays > 0) {
                requestedDays -= 0.5;
            }

            if (requestedDays <= 0) {
                return res.status(400).send({
                    message: "Selected dates consist only of holidays and/or Sundays. No leave days to deduct."
                });
            }

            // 2. Get already used/pending days overlapping this year (handles cross-year leaves)
            const year = parseInt(String(toDateString(start_date)).split('-')[0], 10);
            const yearStartStr = `${year}-01-01`;
            const yearEndStr = `${year}-12-31`;
            const yearHolidays = await getActiveHolidaysSetForYear(year);
            const usedLeaves = await LeaveRequest.findAll({
                where: {
                    staff_id: req.userId,
                    leave_type: leave_type,
                    status: { [Op.in]: ['Approved', 'Pending'] },
                    start_date: { [Op.lte]: yearEndStr },
                    end_date: { [Op.gte]: yearStartStr }
                }
            });

            let usedDaysCount = 0;
            usedLeaves.forEach(leave => {
                const clamped = clampRangeToYear(leave.start_date, leave.end_date, yearStartStr, yearEndStr);
                if (!clamped) return;
                let days = calculateLeaveDays(clamped[0], clamped[1], yearHolidays);
                if (leave.is_half_day && days > 0) {
                    days -= 0.5;
                }
                usedDaysCount += days;
            });

            const reqClamped = clampRangeToYear(start_date, end_date, yearStartStr, yearEndStr);
            const requestedDaysInYear = reqClamped
                ? Math.max(0, calculateLeaveDays(reqClamped[0], reqClamped[1], yearHolidays) - (is_half_day ? 0.5 : 0))
                : requestedDays;
            const totalProjectedDays = usedDaysCount + requestedDaysInYear;

            if (totalProjectedDays > allowedDays) {
                // Get user's manager name
                const user = await Staff.findByPk(req.userId, {
                    attributes: ['approving_manager_id']
                });

                let managerName = 'your manager';
                if (user && user.approving_manager_id) {
                    const manager = await Staff.findByPk(user.approving_manager_id, {
                        attributes: ['firstname', 'lastname']
                    });
                    if (manager) {
                        managerName = `*${manager.firstname} ${manager.lastname}*`;
                    }
                }

                return res.status(400).send({
                    message: `Your leave request exceeds the available balance. Please contact ${managerName} to discuss this leave request.`
                });
            }
        }
        // -----------------------------


        // Check if attendance check-in, time-off, or on-duty has already been recorded on any of the selected dates
        const startDateOnly = String(start_date).split('T')[0].split(' ')[0];
        const endDateOnly = String(end_date).split('T')[0].split(' ')[0];
        const minDate = startDateOnly <= endDateOnly ? startDateOnly : endDateOnly;
        const maxDate = startDateOnly <= endDateOnly ? endDateOnly : startDateOnly;

        const conflictCheck = await checkLeaveConflict(req.userId, minDate, maxDate);
        if (conflictCheck.conflict) {
            return res.status(400).send({
                message: conflictCheck.message
            });
        }

        // Check for overlapping leaves (Pending, Approved, or Active)
        const overlappingLeave = await LeaveRequest.findOne({
            where: {
                staff_id: req.userId,
                status: { [Op.in]: ['Pending', 'Approved'] },
                [Op.or]: [
                    // New leave starts during existing leave
                    {
                        start_date: { [Op.lte]: start_date },
                        end_date: { [Op.gte]: start_date }
                    },
                    // New leave ends during existing leave
                    {
                        start_date: { [Op.lte]: end_date },
                        end_date: { [Op.gte]: end_date }
                    },
                    // New leave completely contains existing leave
                    {
                        start_date: { [Op.gte]: start_date },
                        end_date: { [Op.lte]: end_date }
                    }
                ]
            }
        });

        if (overlappingLeave) {
            return res.status(409).send({
                message: `You already have a leave application from ${overlappingLeave.start_date} to ${overlappingLeave.end_date} that overlaps with the selected dates.`,
                conflictingLeave: {
                    id: overlappingLeave.id,
                    start_date: overlappingLeave.start_date,
                    end_date: overlappingLeave.end_date,
                    status: overlappingLeave.status
                }
            });
        }

        const leave = await LeaveRequest.create({
            staff_id: req.userId,
            leave_type,
            start_date,
            end_date,
            reason,
            is_half_day: is_half_day || false
        });

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: 'CREATE',
            entity: 'LeaveRequest',
            entity_id: leave.id,
            affected_user_id: req.userId,
            description: `Applied for ${leave_type} leave from ${start_date} to ${end_date}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Send Email to Manager
        try {
            console.log('--- Email Trigger: Leave Applied ---');
            const Staff = db.user;
            const user = await Staff.findByPk(req.userId);
            let manager = null;

            if (user && user.approving_manager_id) {
                manager = await Staff.findByPk(user.approving_manager_id);
                console.log(`Manager found: ${manager ? manager.id : 'null'}, Email: ${manager ? manager.email : 'n/a'}`);

                if (manager && manager.email) {
                    console.log(`Sending leave_applied email to ${manager.email}`);
                    await emailService.sendTemplateEmail(manager.email, "leave_applied", {
                        user_name: `${user.firstname} ${user.lastname}`,
                        leave_type: leave_type,
                        start_date: start_date,
                        end_date: end_date,
                        reason: reason
                    });
                    
                    // Check if manager is on leave, notify next level
                    await hierarchyUtil.notifyNextLevelIfManagerOnLeave(manager, user, 'leave', {
                        leave_type: leave_type,
                        start_date: start_date,
                        end_date: end_date,
                        reason: reason
                    });
                } else {
                    console.log('Manager has no email or not found.');
                }
            }

            // Send Confirmation Email to Applicant
            if (user && user.email) {
                console.log(`Sending leave_applied_confirmation email to ${user.email}`);
                const managerEmail = (manager && manager.email) ? manager.email : null;
                await emailService.sendTemplateEmail(user.email, "leave_applied_confirmation", {
                    user_name: `${user.firstname} ${user.lastname}`,
                    leave_type: leave_type,
                    start_date: start_date,
                    end_date: end_date,
                    reason: reason
                }, managerEmail);
            }
        } catch (emailErr) {
            console.error("Failed to send email:", emailErr);
        }

        res.status(201).send({ message: "Leave applied successfully!", leave });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Get My Leaves (History)
exports.getMyLeaves = async (req, res) => {
    try {
        const OnDutyLog = db.on_duty_logs;
        const Staff = db.user;

        // Fetch Leaves
        const leaves = await LeaveRequest.findAll({
            where: { staff_id: req.userId },
            attributes: ['id', 'leave_type', 'start_date', 'end_date', 'reason', 'status', 'rejection_reason', 'manager_id', 'createdAt', 'is_half_day'],
            raw: true
        });

        // Fetch On-Duty Logs
        const onDutyLogs = await OnDutyLog.findAll({
            where: { staff_id: req.userId },
            attributes: ['id', 'client_name', 'location', 'end_location', 'purpose', 'start_time', 'end_time', 'completed_end_time', 'status', 'rejection_reason', 'manager_id'],
            raw: true
        });

        // Helper function to ensure numeric types
        const ensureNumeric = (obj, fields) => {
            const result = { ...obj };
            fields.forEach(field => {
                if (result[field] !== null && result[field] !== undefined) {
                    result[field] = +result[field]; // Unary plus operator converts to number
                }
            });
            return result;
        };

        // Normalize and combine
        const normalizedLeaves = leaves.map(l =>
            ensureNumeric({
                type: 'leave',
                id: l.id,
                title: l.leave_type,
                subtitle: l.reason,
                status: l.status,
                start: l.start_date,
                end: l.end_date,
                rejection_reason: l.rejection_reason,
                manager_id: l.manager_id,
                is_half_day: l.is_half_day,
                date: l.createdAt
            }, ['id', 'manager_id'])
        );

        const normalizedOnDuty = onDutyLogs.map(l =>
            ensureNumeric({
                type: 'on_duty',
                id: l.id,
                title: `On-Duty: ${l.client_name}`,
                subtitle: l.end_location ? `${l.location} to ${l.end_location} - ${l.purpose}` : `${l.location} - ${l.purpose}`,
                status: !l.end_time ? 'Active' : (l.status || 'Pending'),
                start: l.start_time,
                end: l.end_time,
                start_time: l.start_time,
                end_time: l.end_time,
                completed_end_time: l.completed_end_time || l.end_time,
                location: l.location,
                end_location: l.end_location,
                client_name: l.client_name,
                purpose: l.purpose,
                rejection_reason: l.rejection_reason,
                manager_id: l.manager_id,
                date: l.start_time
            }, ['id', 'manager_id'])
        );

        const combined = [...normalizedLeaves, ...normalizedOnDuty];

        // Fetch approver details for approved/rejected items
        for (let item of combined) {
            if (item.manager_id) {
                const approver = await Staff.findByPk(item.manager_id, {
                    attributes: ['staffid', 'firstname', 'lastname', 'email']
                });
                item.approver = approver;
            }
        }

        // Fetch Time Off Requests
        // Note: TimeOffRequest is already defined at top of file
        const timeOffRequests = await TimeOffRequest.findAll({
            where: { staff_id: req.userId },
            attributes: ['id', 'date', 'start_time', 'end_time', 'reason', 'status', 'rejection_reason', 'manager_id', 'createdAt'],
            raw: true
        });

        const normalizedTimeOff = timeOffRequests.map(t => {
            const formatDuration = (start, end) => {
                if (!start || !end) return '';
                const [startH, startM] = start.split(':').map(Number);
                const [endH, endM] = end.split(':').map(Number);
                const startMinutes = startH * 60 + startM;
                const endMinutes = endH * 60 + endM;
                let diff = endMinutes - startMinutes;

                if (diff < 0) diff += 24 * 60; // Handle overnight if needed, though unlikely for single day time-off

                const hours = Math.floor(diff / 60);
                const minutes = diff % 60;

                if (hours > 0 && minutes > 0) return `${hours}hrs ${minutes}mins`;
                if (hours > 0) return `${hours}hrs`;
                return `${minutes}mins`;
            };

            return ensureNumeric({
                type: 'time_off',
                id: t.id,
                title: `Time-Off`,
                subtitle: `${formatDuration(t.start_time, t.end_time)} : ${t.reason}`,
                status: t.status,
                start: t.date, // Use date for sorting/display
                end: t.date,
                rejection_reason: t.rejection_reason,
                manager_id: t.manager_id,
                date: t.date, // Use event date instead of createdAt
                createdAt: t.createdAt,
                start_time: t.start_time,
                end_time: t.end_time,
                reason: t.reason,
                details: { // Extra details specific to time-off
                    date: t.date,
                    start_time: t.start_time,
                    end_time: t.end_time
                }
            }, ['id', 'manager_id']);
        });

        // Add time-off to combined list
        combined.push(...normalizedTimeOff);

        // Fetch approver details for time-off requests
        for (let item of normalizedTimeOff) {
            if (item.manager_id) {
                const approver = await Staff.findByPk(item.manager_id, {
                    attributes: ['staffid', 'firstname', 'lastname', 'email']
                });
                item.approver = approver;
            }
        }

        // Sort by date descending
        combined.sort((a, b) => new Date(b.date) - new Date(a.date));

        res.status(200).send({ items: combined });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Get Pending Requests (Leaves & Completed On-Duty)
exports.getPendingLeaves = async (req, res) => {
    try {
        const OnDutyLog = db.on_duty_logs;
        const Role = db.roles;
        const { Op } = require("sequelize");

        // Get current user's role to determine filtering
        const currentUser = await Staff.findByPk(req.userId);
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        // Check if user has any leave approval permission
        if (!userRole || userRole.can_approve_leave === 'none') {
            return res.status(403).send({
                message: "You don't have permission to view leave requests."
            });
        }

        const canApproveAllLeave = userRole.can_approve_leave === 'all';

        // If user can only approve subordinates, get their reportees
        let reporteeIds = [];
        if (!canApproveAllLeave) {
            const reportees = await Staff.findAll({
                attributes: ['staffid'],
                where: { approving_manager_id: req.userId },
                raw: true
            });
            reporteeIds = reportees.map(r => r.staffid);
            if (reporteeIds.length === 0) {
                return res.status(200).send({ items: [] });
            }
        }

        // Build where clause for leaves
        let leaveWhere = { status: 'Pending' };
        if (!canApproveAllLeave) {
            leaveWhere.staff_id = { [Op.in]: reporteeIds };
        }

        // Fetch Pending Leaves
        const leaves = await LeaveRequest.findAll({
            where: leaveWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['firstname', 'lastname', 'email', 'role']
            }],
            order: [['createdAt', 'ASC']]
        });

        // Build where clause for on-duty
        let onDutyWhere = {
            status: 'Pending',
            end_time: { [Op.ne]: null } // Only completed visits
        };
        if (!canApproveAllLeave) {
            onDutyWhere.staff_id = { [Op.in]: reporteeIds };
        }

        // Fetch Pending Completed On-Duty Logs (End time is not null, Status is Pending)
        const onDutyLogs = await OnDutyLog.findAll({
            where: onDutyWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['firstname', 'lastname', 'email', 'role']
            }],
            order: [['start_time', 'ASC']]
        });

        // Normalize and combine
        const normalizedLeaves = leaves.map(l => ({
            type: 'leave',
            id: l.id,
            staff_id: l.staff_id,
            tblstaff: l.user,
            title: l.leave_type,
            reason: l.reason,
            start_date: l.start_date,
            end_date: l.end_date,
            is_half_day: l.is_half_day,
            createdAt: l.createdAt
        }));

        // Get timezone for formatting on-duty times
        const tz1 = await getAppTimezone();

        const normalizedOnDuty = onDutyLogs.map(l => ({
            type: 'on_duty',
            id: l.id,
            staff_id: l.staff_id,
            tblstaff: l.user,
            title: `On-Duty: ${l.client_name}`,
            reason: l.end_location ? `${l.purpose} (${l.location} to ${l.end_location})` : `${l.purpose} (${l.location})`,
            start_date: formatDateInTimezone(l.start_time, tz1),
            end_date: formatDateInTimezone(l.end_time, tz1),
            createdAt: l.start_time,
            client_name: l.client_name,
            location: l.location,
            end_location: l.end_location,
            purpose: l.purpose,
            start_time: formatDateInTimezone(l.start_time, tz1),
            end_time: formatDateInTimezone(l.end_time, tz1),
            completed_end_time: formatDateInTimezone(l.completed_end_time || l.end_time, tz1),
            start_lat: l.start_lat,
            start_long: l.start_long,
            end_lat: l.end_lat,
            end_long: l.end_long
        }));

        const combined = [...normalizedLeaves, ...normalizedOnDuty];

        // Build where clause for Time-Off
        let timeOffWhere = { status: 'Pending' };
        if (!canApproveAllLeave) { // Assuming leave approval permission covers time-off for now
            timeOffWhere.staff_id = { [Op.in]: reporteeIds };
        }


        const timeOffRequests = await TimeOffRequest.findAll({
            where: timeOffWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['firstname', 'lastname', 'email', 'role']
            }],
            order: [['createdAt', 'ASC']]
        });

        const normalizedTimeOff = timeOffRequests.map(t => ({
            type: 'time_off',
            id: t.id,
            staff_id: t.staff_id,
            tblstaff: t.user,
            title: `Time-Off (${t.start_time} - ${t.end_time})`,
            reason: t.reason,
            start_date: t.date,
            end_date: t.date,
            createdAt: t.createdAt,
            // Specific fields
            date: t.date,
            start_time: t.start_time,
            end_time: t.end_time
        }));

        combined.push(...normalizedTimeOff);

        combined.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

        res.status(200).send({ items: combined });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Get Manageable Requests (Filtered by Status)
exports.getManageableRequests = async (req, res) => {
    try {
        const OnDutyLog = db.on_duty_logs;
        const { Op } = require("sequelize");

        // Get status from query, default to 'Pending'
        const status = req.query.status || 'Pending';
        const staffNameFilter = req.query.staff_name;
        const leaveTypeFilter = req.query.leave_type;

        // Get pagination parameters
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;

        // Get current user's role to determine filtering
        const currentUser = await Staff.findByPk(req.userId);
        const Role = db.roles;
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;
        const roleActive = userRole && userRole.active !== false;
        const hasLeaveApproval = roleActive && (userRole.can_approve_leave === 'subordinates' || userRole.can_approve_leave === 'all');
        const hasOnDutyApproval = roleActive && (userRole.can_approve_onduty === 'subordinates' || userRole.can_approve_onduty === 'all');
        const hasTimeOffApproval = roleActive && (userRole.can_approve_timeoff === 'subordinates' || userRole.can_approve_timeoff === 'all');
        const canApproveAllLeave = roleActive && userRole.can_approve_leave === 'all';
        const canApproveAllOnDuty = roleActive && userRole.can_approve_onduty === 'all';
        const canApproveAllTimeOff = roleActive && userRole.can_approve_timeoff === 'all';

        // Get subordinates (direct reportees) for filtering
        let subordinates = await Staff.findAll({
            attributes: ['staffid', 'firstname', 'lastname', 'email', 'role'],
            where: { approving_manager_id: req.userId, active: 1 },
            raw: true
        });
        const subordinateIds = subordinates.map(s => s.staffid);

        // Get all active staff for 'all' permissions
        let allStaff = [];
        if (canApproveAllLeave || canApproveAllOnDuty || canApproveAllTimeOff) {
            allStaff = await Staff.findAll({
                attributes: ['staffid', 'firstname', 'lastname', 'email', 'role'],
                where: { active: 1 },
                raw: true
            });
        }

        // Determine manageable staff for name filter dropdown
        // Use the broadest permission available
        let manageableStaff = [];
        if (canApproveAllLeave || canApproveAllOnDuty || canApproveAllTimeOff) {
            manageableStaff = allStaff;
        } else {
            manageableStaff = subordinates;
        }


        // Build where clause for leaves
        let leaveWhere = { status: status };

        // Determine which staff to use for leave requests based on permission
        const leaveStaffList = !hasLeaveApproval ? [] : (canApproveAllLeave ? allStaff : subordinates);
        const leaveStaffIds = leaveStaffList.map(s => s.staffid);

        // Apply staff name filter if provided
        if (staffNameFilter && staffNameFilter !== 'All') {
            // Filter by name from the staff this user can approve leave for
            const filteredIds = leaveStaffList
                .filter(s => `${s.firstname} ${s.lastname}` === staffNameFilter)
                .map(s => s.staffid);
            leaveWhere.staff_id = { [Op.in]: filteredIds.length > 0 ? filteredIds : [] };
        } else {
            // No name filter - apply permission-based filtering
            if (!canApproveAllLeave) {
                leaveWhere.staff_id = { [Op.in]: leaveStaffIds.length > 0 ? leaveStaffIds : [-1] };
            }
        }

        // Apply leave type filter
        if (leaveTypeFilter && leaveTypeFilter !== 'All') {
            leaveWhere.leave_type = leaveTypeFilter;
        }

        // Fetch Leaves with pagination
        const leaves = await LeaveRequest.findAll({
            where: leaveWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['firstname', 'lastname', 'email', 'role']
            }],
            order: [['createdAt', 'DESC']],
            limit: limit,
            offset: (page - 1) * limit
        });

        // Get total count of leaves
        const totalLeaveCount = await LeaveRequest.count({
            where: leaveWhere
        });

        // Build where clause for on-duty logs
        let onDutyWhere = { status: status };
        if (status === 'Pending') {
            onDutyWhere.end_time = { [Op.ne]: null };
        }

        // Determine which staff to use for on-duty requests based on permission
        const onDutyStaffList = !hasOnDutyApproval ? [] : (canApproveAllOnDuty ? allStaff : subordinates);
        const onDutyStaffIds = onDutyStaffList.map(s => s.staffid);

        // Apply staff name filter if provided
        if (staffNameFilter && staffNameFilter !== 'All') {
            // Filter by name from the staff this user can approve on-duty for
            const filteredIds = onDutyStaffList
                .filter(s => `${s.firstname} ${s.lastname}` === staffNameFilter)
                .map(s => s.staffid);
            onDutyWhere.staff_id = { [Op.in]: filteredIds.length > 0 ? filteredIds : [] };
        } else {
            // No name filter - apply permission-based filtering
            if (!canApproveAllOnDuty) {
                onDutyWhere.staff_id = { [Op.in]: onDutyStaffIds.length > 0 ? onDutyStaffIds : [-1] };
            }
        }

        // Apply leave type filter - if a specific leave type is selected, on-duty logs won't match
        if (leaveTypeFilter && leaveTypeFilter !== 'All') {
            onDutyWhere.id = { [Op.in]: [] }; // Force empty for on-duty when filtering by leave type
        }

        const onDutyLogs = await OnDutyLog.findAll({
            where: onDutyWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['firstname', 'lastname', 'email', 'role']
            }],
            order: [['start_time', 'DESC']],
            limit: limit,
            offset: (page - 1) * limit
        });

        // Get total count of on-duty logs
        const totalOnDutyCount = await OnDutyLog.count({
            where: onDutyWhere
        });

        // Normalize leaves
        const normalizedLeaves = leaves.map(l => {
            return {
                type: 'leave',
                id: l.id,
                staff_id: l.staff_id,
                tblstaff: l.user,
                title: l.leave_type,
                reason: l.reason,
                start_date: l.start_date,
                end_date: l.end_date,
                is_half_day: l.is_half_day,
                status: l.status,
                rejection_reason: l.rejection_reason,
                manager_id: l.manager_id,
                createdAt: l.createdAt,
                updatedAt: l.updatedAt
            };
        });

        // Normalize on-duty logs with timezone-aware formatting
        const tz = await getAppTimezone();
        const normalizedOnDuty = onDutyLogs.map(l => {
            return {
                type: 'on_duty',
                id: l.id,
                staff_id: l.staff_id,
                tblstaff: l.user,
                title: `On-Duty: ${l.client_name}`,
                reason: l.end_location ? `${l.purpose} (${l.location} to ${l.end_location})` : `${l.purpose} (${l.location})`,
                start_date: formatDateInTimezone(l.start_time, tz),
                end_date: formatDateInTimezone(l.end_time, tz),
                status: l.status,
                rejection_reason: l.rejection_reason,
                manager_id: l.manager_id,
                createdAt: l.start_time,
                updatedAt: l.updatedAt,
                client_name: l.client_name,
                location: l.location,
                end_location: l.end_location,
                purpose: l.purpose,
                start_time: formatDateInTimezone(l.start_time, tz),
                end_time: formatDateInTimezone(l.end_time, tz),
                start_lat: l.start_lat,
                start_long: l.start_long,
                end_lat: l.end_lat,
                end_long: l.end_long
            };
        });

        const combined = [...normalizedLeaves, ...normalizedOnDuty];

        // Build where clause for Time-Off
        const timeOffWhere = { status: status };

        // Determine which staff to use for time-off requests based on permission
        const timeOffStaffList = !hasTimeOffApproval ? [] : (canApproveAllTimeOff ? allStaff : subordinates);
        const timeOffStaffIds = timeOffStaffList.map(s => s.staffid);

        // Apply staff name filter if provided
        if (staffNameFilter && staffNameFilter !== 'All') {
            // Filter by name from the staff this user can approve time-off for
            const filteredIds = timeOffStaffList
                .filter(s => `${s.firstname} ${s.lastname}` === staffNameFilter)
                .map(s => s.staffid);
            timeOffWhere.staff_id = { [Op.in]: filteredIds.length > 0 ? filteredIds : [] };
        } else {
            // No name filter - apply permission-based filtering
            if (!canApproveAllTimeOff) {
                timeOffWhere.staff_id = { [Op.in]: timeOffStaffIds.length > 0 ? timeOffStaffIds : [-1] };
            }
        }

        // Apply leave type filter - Time-Off is not a leave type, so skip if specific leave type selected
        if (leaveTypeFilter && leaveTypeFilter !== 'All') {
            timeOffWhere.id = { [Op.in]: [] };
        }


        const timeOffRequests = await TimeOffRequest.findAll({
            where: timeOffWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['firstname', 'lastname', 'email', 'role']
            }],
            order: [['createdAt', 'DESC']],
            limit: limit,
            offset: (page - 1) * limit
        });

        const totalTimeOffCount = await TimeOffRequest.count({ where: timeOffWhere });

        const normalizedTimeOff = timeOffRequests.map(t => ({
            type: 'time_off',
            id: t.id,
            staff_id: t.staff_id,
            tblstaff: t.user,
            title: `Time-Off`,
            reason: `${t.start_time} - ${t.end_time}: ${t.reason}`,
            start_date: t.date,
            end_date: t.date,
            status: t.status,
            rejection_reason: t.rejection_reason,
            manager_id: t.manager_id,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt,
            // Specifics
            date: t.date,
            start_time: t.start_time,
            end_time: t.end_time
        }));

        // Combine paginated results
        const paginatedItems = [...normalizedLeaves, ...normalizedOnDuty, ...normalizedTimeOff];

        // Fetch approver details for approved/rejected items
        for (let item of paginatedItems) {
            if (item.manager_id) {
                const approver = await Staff.findByPk(item.manager_id, {
                    attributes: ['staffid', 'firstname', 'lastname', 'email']
                });
                item.approver = approver;
            }
        }

        // Calculate pagination based on max count of any stream
        const totalPages = Math.ceil(Math.max(totalLeaveCount, totalOnDutyCount, totalTimeOffCount) / limit);

        res.status(200).send({
            items: paginatedItems,
            manageableStaff: manageableStaff, // For frontend filtering
            permissions: {
                role: currentUser?.role || null,
                hierarchy_level: roleActive ? userRole.hierarchy_level : null,
                can_approve_leave: roleActive ? (userRole.can_approve_leave || 'none') : 'none',
                can_approve_onduty: roleActive ? (userRole.can_approve_onduty || 'none') : 'none',
                can_approve_timeoff: roleActive ? (userRole.can_approve_timeoff || 'none') : 'none'
            },
            pagination: {
                currentPage: page,
                pageSize: limit,
                totalCount: totalLeaveCount + totalOnDutyCount + totalTimeOffCount,
                totalPages: totalPages,
                leaveCount: totalLeaveCount,
                onDutyCount: totalOnDutyCount,
                timeOffCount: totalTimeOffCount,
                hasNextPage: page < totalPages,
                hasPrevPage: page > 1
            }
        });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Update Leave Status (Approve/Reject)
exports.updateLeaveStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, rejection_reason } = req.body;

        const leave = await LeaveRequest.findByPk(id);
        if (!leave) {
            return res.status(404).send({ message: "Leave request not found." });
        }

        // Validate user has permission to approve leave requests
        const currentUser = await Staff.findByPk(req.userId);
        const Role = db.roles;
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        if (!userRole || !userRole.can_approve_leave || userRole.can_approve_leave === 'none') {
            return res.status(403).send({ message: "You don't have permission to approve leave requests." });
        }

        // Prevent self-approval (Send 400 to show toast without logging out)
        if (Number(leave.staff_id) === Number(req.userId)) {
            let managerInfo = '';
            if (currentUser.approving_manager_id) {
                const manager = await Staff.findByPk(currentUser.approving_manager_id, {
                    attributes: ['firstname', 'lastname']
                });
                if (manager) {
                    managerInfo = ` Please contact ${manager.firstname} ${manager.lastname} for approval.`;
                }
            }
            return res.status(400).send({ message: `You cannot approve or reject your own requests.${managerInfo}` });
        }

        const requestingUser = await Staff.findByPk(leave.staff_id);

        // Prevent lower member from approving requests of higher role member
        if (requestingUser && requestingUser.role) {
            const requestingUserRole = await Role.findByPk(requestingUser.role);
            if (requestingUserRole && userRole.hierarchy_level > requestingUserRole.hierarchy_level) {
                return res.status(400).send({ message: "You cannot approve or reject requests from a higher role member." });
            }
        }

        // If permission is 'subordinates', validate the request is from a subordinate
        if (userRole.can_approve_leave === 'subordinates') {
            if (!requestingUser || requestingUser.approving_manager_id !== req.userId) {
                return res.status(400).send({ message: "You can only approve leave requests from your direct subordinates." });
            }
        }

        const oldStatus = leave.status;
        const oldReason = leave.rejection_reason;

        // If only rejection_reason is being updated (no status change)
        if (!status && rejection_reason !== undefined) {
            // Only allow updating rejection reason if the request is already rejected
            if (leave.status !== 'Rejected') {
                return res.status(400).send({ message: "Can only update rejection reason for rejected requests." });
            }

            // Only the person who rejected it can edit the reason
            if (Number(leave.manager_id) !== Number(req.userId)) {
                return res.status(403).send({ message: "Only the person who rejected this request can edit the rejection reason." });
            }

            leave.rejection_reason = rejection_reason;
            await leave.save();

            // Log activity as UPDATE action
            await logActivity({
                admin_id: req.userId,
                action: 'UPDATE',
                entity: 'LeaveRequest',
                entity_id: leave.id,
                affected_user_id: leave.staff_id,
                old_values: { rejection_reason: oldReason },
                new_values: { rejection_reason: rejection_reason },
                description: `Updated rejection reason for ${leave.leave_type}`,
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });

            return res.status(200).send({
                message: 'Rejection reason updated successfully!',
                leave
            });
        }

        // Standard status update logic
        if (!['Approved', 'Rejected', 'Pending'].includes(status)) {
            return res.status(400).send({ message: "Invalid status! Must be 'Approved', 'Rejected', or 'Pending'." });
        }

        leave.status = status;

        if (status === 'Pending') {
            leave.manager_id = null;
            leave.rejection_reason = null;
        } else {
            leave.manager_id = req.userId; // Approver ID
            if (status === 'Rejected') {
                leave.rejection_reason = rejection_reason;
            } else { // If status is 'Approved'
                leave.rejection_reason = null; // Ensure it's cleared if approved
            }
        }

        await leave.save();

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: status === 'Approved' ? 'APPROVE' : (status === 'Rejected' ? 'REJECT' : 'UPDATE'),
            entity: 'LeaveRequest',
            entity_id: leave.id,
            affected_user_id: leave.staff_id,
            old_values: { status: oldStatus },
            new_values: { status: status, rejection_reason: rejection_reason || null },
            description: `${status === 'Approved' ? 'Approved' : (status === 'Rejected' ? 'Rejected' : 'Updated')} leave request for ${leave.leave_type}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Fetch approver details if approved/rejected
        let approver = null;
        if (leave.manager_id) {
            const Staff = db.user;
            approver = await Staff.findByPk(leave.manager_id, {
                attributes: ['staffid', 'firstname', 'lastname', 'email']
            });
        }

        // Send Email to User
        try {
            const user = await Staff.findByPk(leave.staff_id);
            if (user && user.email && (status === 'Approved' || status === 'Rejected')) {
                const templateSlug = status === 'Approved' ? 'leave_approved' : 'leave_rejected';
                console.log(`--- Email Trigger: Leave ${status} ---`);
                console.log(`Sending email to ${user.email}`);

                // Get manager email for CC if available
                const managerEmail = approver && approver.email ? approver.email : null;

                emailService.sendTemplateEmail(user.email, templateSlug, {
                    user_name: `${user.firstname} ${user.lastname}`,
                    leave_type: leave.leave_type,
                    start_date: leave.start_date,
                    end_date: leave.end_date,
                    rejection_reason: rejection_reason || ""
                }, managerEmail);
            } else {
                console.log('User has no email or not found for leave status update.');
            }
        } catch (emailErr) {

            console.error("Failed to send email:", emailErr);
        }

        res.status(200).send({
            message: `Leave ${status} successfully!`,
            leave,
            approver
        });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Update Leave Details (User Edit)
exports.updateLeaveDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const { leave_type, start_date, end_date, reason, is_half_day } = req.body;

        const leave = await LeaveRequest.findByPk(id);
        if (!leave) {
            return res.status(404).send({ message: "Leave request not found." });
        }

        // Only allow editing if Pending
        if (leave.status !== 'Pending') {
            return res.status(400).send({ message: "Cannot edit a request that is already processed (Approved/Rejected)." });
        }

        // Allow editing by the owner only
        if (leave.staff_id !== req.userId) {
            return res.status(403).send({ message: "Unauthorized to edit this request." });
        }

        // Validate that updated dates do not fall on a Sunday or company holiday
        if (start_date || end_date) {
            const parseDateParts = (d) => { const p = String(d).split('T')[0].split('-'); return new Date(parseInt(p[0]), parseInt(p[1]) - 1, parseInt(p[2])); };
            if (start_date) {
                if (parseDateParts(start_date).getDay() === 0) {
                    return res.status(400).send({ message: "Start date cannot be a Sunday." });
                }
                const startDateStr = toDateString(start_date);
                const holiday = await isDateHoliday(startDateStr);
                if (holiday.isHoliday) {
                    return res.status(400).send({ message: `Start date cannot fall on a company holiday (${holiday.holidayName}).` });
                }
            }
            if (end_date) {
                if (parseDateParts(end_date).getDay() === 0) {
                    return res.status(400).send({ message: "End date cannot be a Sunday." });
                }
                const endDateStr = toDateString(end_date);
                const holiday = await isDateHoliday(endDateStr);
                if (holiday.isHoliday) {
                    return res.status(400).send({ message: `End date cannot fall on a company holiday (${holiday.holidayName}).` });
                }
            }
        }
        if (start_date || end_date) {
            const checkStartDate = String(start_date || leave.start_date).split('T')[0].split(' ')[0];
            const checkEndDate = String(end_date || leave.end_date).split('T')[0].split(' ')[0];
            const minEditDate = checkStartDate <= checkEndDate ? checkStartDate : checkEndDate;
            const maxEditDate = checkStartDate <= checkEndDate ? checkEndDate : checkStartDate;

            // Check if attendance, time-off, or on-duty has already been recorded on any of the target dates
            const conflictCheck = await checkLeaveConflict(req.userId, minEditDate, maxEditDate, id);
            if (conflictCheck.conflict) {
                return res.status(400).send({
                    message: conflictCheck.message
                });
            }

            const overlappingLeave = await LeaveRequest.findOne({
                where: {
                    staff_id: req.userId,
                    id: { [Op.ne]: id }, // Exclude current leave
                    status: { [Op.in]: ['Pending', 'Approved'] },
                    [Op.or]: [
                        // New leave starts during existing leave
                        {
                            start_date: { [Op.lte]: checkStartDate },
                            end_date: { [Op.gte]: checkStartDate }
                        },
                        // New leave ends during existing leave
                        {
                            start_date: { [Op.lte]: checkEndDate },
                            end_date: { [Op.gte]: checkEndDate }
                        },
                        // New leave completely contains existing leave
                        {
                            start_date: { [Op.gte]: checkStartDate },
                            end_date: { [Op.lte]: checkEndDate }
                        }
                    ]
                }
            });

            if (overlappingLeave) {
                return res.status(409).send({
                    message: `You already have a leave application from ${overlappingLeave.start_date} to ${overlappingLeave.end_date} that overlaps with the selected dates.`,
                    conflictingLeave: {
                        id: overlappingLeave.id,
                        start_date: overlappingLeave.start_date,
                        end_date: overlappingLeave.end_date,
                        status: overlappingLeave.status
                    }
                });
            }

            const finalStartStr = toDateString(checkStartDate);
            const finalEndStr = toDateString(checkEndDate);
            const holidaysMap = await getActiveHolidaysMap(finalStartStr, finalEndStr);
            let requestedDays = calculateLeaveDays(finalStartStr, finalEndStr, holidaysMap);
            const effectiveHalfDay = is_half_day !== undefined ? is_half_day : leave.is_half_day;
            if (effectiveHalfDay && requestedDays > 0) {
                requestedDays -= 0.5;
            }
            if (requestedDays <= 0) {
                return res.status(400).send({
                    message: "Selected dates consist only of holidays and/or Sundays. No leave days to deduct."
                });
            }
        }

        if (leave_type) leave.leave_type = leave_type;
        if (start_date) leave.start_date = start_date;
        if (end_date) leave.end_date = end_date;
        if (reason) leave.reason = reason;
        if (is_half_day !== undefined) leave.is_half_day = is_half_day;

        await leave.save();

        await logActivity({
            admin_id: req.userId,
            action: 'UPDATE',
            entity: 'LeaveRequest',
            entity_id: leave.id,
            affected_user_id: leave.staff_id,
            description: `Updated leave request ID: ${leave.id} (${leave.leave_type})`,
            new_values: { leave_type, start_date, end_date, reason, is_half_day },
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({ message: "Leave request updated successfully!", leave });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Update On-Duty Status (Approve/Reject)
exports.updateOnDutyStatus = async (req, res) => {
    try {
        const OnDutyLog = db.on_duty_logs;
        const { id } = req.params;
        const { status, rejection_reason } = req.body;

        const log = await OnDutyLog.findByPk(id);
        if (!log) {
            return res.status(404).send({ message: "On-Duty log not found." });
        }

        const oldStatus = log.status;
        const oldReason = log.rejection_reason;

        // If only rejection_reason is being updated (no status change)
        if (!status && rejection_reason !== undefined) {
            // Only allow updating rejection reason if the request is already rejected
            if (log.status !== 'Rejected') {
                return res.status(400).send({ message: "Can only update rejection reason for rejected requests." });
            }

            // Only the person who rejected it can edit the reason
            if (Number(log.manager_id) !== Number(req.userId)) {
                return res.status(403).send({ message: "Only the person who rejected this request can edit the rejection reason." });
            }

            log.rejection_reason = rejection_reason;
            await log.save();

            // Log activity as UPDATE action
            await logActivity({
                admin_id: req.userId,
                action: 'UPDATE',
                entity: 'OnDutyLog',
                entity_id: log.id,
                affected_user_id: log.staff_id,
                old_values: { rejection_reason: oldReason },
                new_values: { rejection_reason: rejection_reason },
                description: `Updated rejection reason for ${log.client_name}`,
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });

            return res.status(200).send({
                message: 'Rejection reason updated successfully!',
                log
            });
        }

        // Standard status update logic
        if (!['Approved', 'Rejected', 'Pending'].includes(status)) {
            return res.status(400).send({ message: "Invalid status! Must be 'Approved', 'Rejected', or 'Pending'." });
        }

        log.status = status;

        if (status === 'Pending') {
            log.manager_id = null;
            log.rejection_reason = null;
        } else {
            log.manager_id = req.userId; // Approver ID
            if (status === 'Rejected') {
                log.rejection_reason = rejection_reason;
            } else { // If status is 'Approved'
                log.rejection_reason = null; // Ensure it's cleared if approved
            }
        }

        await log.save();

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: status === 'Approved' ? 'APPROVE' : (status === 'Rejected' ? 'REJECT' : 'UPDATE'),
            entity: 'OnDutyLog',
            entity_id: log.id,
            affected_user_id: log.staff_id,
            old_values: { status: oldStatus },
            new_values: { status: status, rejection_reason: rejection_reason || null },
            description: `${status === 'Approved' ? 'Approved' : (status === 'Rejected' ? 'Rejected' : 'Updated')} on-duty request for ${log.client_name}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Fetch approver details if approved/rejected
        let approver = null;
        if (log.manager_id) {
            const Staff = db.user;
            approver = await Staff.findByPk(log.manager_id, {
                attributes: ['staffid', 'firstname', 'lastname', 'email']
            });
        }

        res.status(200).send({
            message: `On-Duty visit ${status} successfully!`,
            log,
            approver
        });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Get Admin Stats
exports.getAdminStats = async (req, res) => {
    try {
        const OnDutyLog = db.on_duty_logs;
        const Staff = db.user;
        const Role = db.roles;
        const { Op } = require("sequelize");

        // Get current user's role to determine filtering
        const currentUser = await Staff.findByPk(req.userId);
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;
        const canViewAllReports = userRole && userRole.can_view_reports === 'all';

        // If user can only view subordinates, get their reportees
        let reporteeIds = [];
        if (!canViewAllReports) {
            const reportees = await Staff.findAll({
                attributes: ['staffid'],
                where: { approving_manager_id: req.userId },
                raw: true
            });
            reporteeIds = reportees.map(r => r.staffid);
        }

        // Build where clause
        let leaveWhere = {};
        let onDutyWhere = {};
        if (!canViewAllReports && reporteeIds.length > 0) {
            leaveWhere.staff_id = { [Op.in]: reporteeIds };
            onDutyWhere.staff_id = { [Op.in]: reporteeIds };
        } else if (!canViewAllReports) {
            // User with no reportees
            return res.status(200).send({
                pendingLeaves: 0,
                approvedLeaves: 0,
                rejectedLeaves: 0,
                pendingOnDuty: 0,
                approvedOnDuty: 0,
                rejectedOnDuty: 0,
                activeOnDuty: 0
            });
        }

        const pendingLeaves = await LeaveRequest.count({ where: { ...leaveWhere, status: 'Pending' } });
        const approvedLeaves = await LeaveRequest.count({ where: { ...leaveWhere, status: 'Approved' } });
        const rejectedLeaves = await LeaveRequest.count({ where: { ...leaveWhere, status: 'Rejected' } });

        // For on-duty: Pending means completed but awaiting approval (end_time is not null)
        const pendingOnDuty = await OnDutyLog.count({ where: { ...onDutyWhere, status: 'Pending', end_time: { [Op.ne]: null } } });
        const approvedOnDuty = await OnDutyLog.count({ where: { ...onDutyWhere, status: 'Approved' } });
        const rejectedOnDuty = await OnDutyLog.count({ where: { ...onDutyWhere, status: 'Rejected' } });
        const activeOnDuty = await OnDutyLog.count({ where: { ...onDutyWhere, end_time: null } });

        console.log('Dashboard stats:', { pendingLeaves, approvedLeaves, rejectedLeaves, pendingOnDuty, approvedOnDuty, rejectedOnDuty, activeOnDuty });

        res.status(200).send({
            pendingLeaves,
            approvedLeaves,
            rejectedLeaves,
            pendingOnDuty,
            approvedOnDuty,
            rejectedOnDuty,
            activeOnDuty
        });
    } catch (err) {
        console.error('Error in getAdminStats:', err);
        res.status(500).send({ message: err.message });
    }
};
// Get My Stats (For Mobile Dashboard)
exports.getMyStats = async (req, res) => {
    try {
        const OnDutyLog = db.on_duty_logs;
        const { Op } = require("sequelize");

        console.log('[getMyStats] Fetching stats for user:', req.userId);

        const pendingCount = await LeaveRequest.count({ where: { staff_id: req.userId, status: 'Pending' } });
        const approvedCount = await LeaveRequest.count({ where: { staff_id: req.userId, status: 'Approved' } });
        const rejectedCount = await LeaveRequest.count({ where: { staff_id: req.userId, status: 'Rejected' } });
        const totalLeaves = await LeaveRequest.count({ where: { staff_id: req.userId } });

        console.log('[getMyStats] Leave counts - Total:', totalLeaves, 'Pending:', pendingCount, 'Approved:', approvedCount, 'Rejected:', rejectedCount);

        const rejectedOnDutyCount = await OnDutyLog.count({ where: { staff_id: req.userId, status: 'Rejected' } });
        const approvedOnDutyCount = await OnDutyLog.count({ where: { staff_id: req.userId, status: 'Approved' } });
        const onDutyCount = await OnDutyLog.count({ where: { staff_id: req.userId } });
        const activeOnDutyCount = await OnDutyLog.count({ where: { staff_id: req.userId, end_time: null } });

        console.log('[getMyStats] OnDuty counts - Total:', onDutyCount, 'Active:', activeOnDutyCount, 'Approved:', approvedOnDutyCount, 'Rejected:', rejectedOnDutyCount);

        const pendingOnDutyCount = await OnDutyLog.count({
            where: {
                staff_id: req.userId,
                status: 'Pending',
                end_time: { [Op.ne]: null }
            }
        });

        console.log('[getMyStats] Pending OnDuty:', pendingOnDutyCount);

        const stats = {
            totalLeaves: totalLeaves,
            pendingLeaves: pendingCount + pendingOnDutyCount,
            approvedLeaves: approvedCount + approvedOnDutyCount,
            rejectedLeaves: rejectedCount + rejectedOnDutyCount,
            activeOnDuty: activeOnDutyCount,
            onDutyLeaves: onDutyCount
        };

        console.log('[getMyStats] Final stats:', JSON.stringify(stats));
        res.status(200).send(stats);
    } catch (err) {
        console.error('[getMyStats Error]:', err);
        res.status(500).send({ message: err.message });
    }
};

// Delete Leave Request
exports.deleteLeave = async (req, res) => {
    const { id } = req.params;
    const userId = req.userId;

    try {
        const requestId = parseInt(id, 10);
        if (isNaN(requestId)) {
            return res.status(400).send({ message: "Invalid request ID format." });
        }

        // Try to find and delete leave request first
        const leaveRequest = await LeaveRequest.findOne({
            where: { id: requestId, staff_id: userId }
        });

        if (leaveRequest) {
            if (leaveRequest.status !== 'Pending') {
                return res.status(403).send({ message: "Cannot delete a request that has already been processed." });
            }

            await leaveRequest.destroy();
            await logActivity({
                admin_id: userId,
                action: 'DELETE',
                entity: 'LeaveRequest',
                entity_id: requestId,
                affected_user_id: userId,
                description: `Deleted leave request ID: ${requestId} (${leaveRequest.leave_type || 'Leave'})`,
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });
            return res.status(200).send({ message: "Leave request deleted successfully." });
        }

        // If not a leave request, try to find and delete on-duty log
        const onDutyLog = await OnDutyLog.findOne({
            where: { id: requestId, staff_id: userId }
        });

        if (onDutyLog) {
            const status = (onDutyLog.status || '').toLowerCase();
            if (status !== '' && status !== 'pending') {
                return res.status(403).send({ message: "Cannot delete a request that has already been processed." });
            }

            await onDutyLog.destroy();
            await logActivity({
                admin_id: userId,
                action: 'DELETE',
                entity: 'OnDutyLog',
                entity_id: requestId,
                affected_user_id: userId,
                description: `Deleted on-duty request ID: ${requestId}`,
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });
            return res.status(200).send({ message: "On-duty request deleted successfully." });
        }

        return res.status(404).send({ message: "Leave/On-Duty request not found." });

    } catch (error) {
        console.error(`Error deleting request:`, error);
        res.status(500).send({ message: "Error deleting request.", error: error.message });
    }
};
// Get leave balance for a specific user
exports.getUserLeaveBalance = async (req, res) => {
    const { userId } = req.params;

    try {
        console.log(`[BALANCE] Fetching leave balance for user: ${userId}`);

        // Get user's gender
        const TblStaff = db.user;
        const user = await TblStaff.findByPk(userId);

        if (!user) {
            return res.status(404).send({
                message: "User not found."
            });
        }

        // Enforce scope check: allow self or any 'all' scope permission; otherwise require subordinate relationship
        const requestorId = req.userId;
        if (parseInt(requestorId) !== parseInt(userId)) {
            const requestor = await TblStaff.findByPk(requestorId);
            const Role = db.roles;
            const requestorRole = requestor?.role ? await Role.findByPk(requestor.role) : null;
            const canViewAll = requestorRole && (
                requestorRole.can_view_users === 'all' ||
                requestorRole.can_manage_users === 'all' ||
                requestorRole.can_approve_leave === 'all' ||
                requestorRole.can_approve_onduty === 'all' ||
                requestorRole.can_approve_timeoff === 'all' ||
                requestorRole.hierarchy_level === 0
            );
            if (!canViewAll && parseInt(user.approving_manager_id) !== parseInt(requestorId)) {
                return res.status(403).send({
                    message: "Access denied. You can only view leave balance for your subordinates."
                });
            }
        }

        console.log(`[BALANCE] User gender: ${user.gender}`);

        const appTz = await getAppTimezone();
        const currentYear = parseInt(String(getDateInTimezone(new Date(), appTz)).split('-')[0], 10);
        const requestedYear = parseInt(req.query.year, 10);
        const targetYear = (Number.isInteger(requestedYear) && requestedYear >= 2000 && requestedYear <= 2100)
            ? requestedYear
            : currentYear;
        const yearStartStr = `${targetYear}-01-01`;
        const yearEndStr = `${targetYear}-12-31`;

        // Only consider leave types explicitly assigned to user in user_leave_types
        const LeaveType = db.leave_types;
        const UserLeaveType = db.user_leave_types;

        const assignedLeaveTypes = await UserLeaveType.findAll({
            where: { user_id: userId },
            include: [{ model: LeaveType, as: 'leave_type', where: { status: true } }]
        });

        const yearHolidays = await getActiveHolidaysSetForYear(targetYear);
        const balances = [];
        for (const ult of assignedLeaveTypes) {
            const leaveType = ult.leave_type;

            // Check gender restriction
            if (leaveType.gender_restriction && leaveType.gender_restriction.length > 0 && !leaveType.gender_restriction.includes(user.gender)) {
                console.log(`[BALANCE] Skipping ${leaveType.name} due to gender restriction`);
                continue;
            }

            // Get approved/active/pending leaves overlapping TARGET YEAR (handles cross-year leaves)
            const usedLeaves = await LeaveRequest.findAll({
                where: {
                    staff_id: userId,
                    leave_type: leaveType.name,
                    status: { [Op.in]: ['Pending', 'Approved', 'Active'] },
                    start_date: { [Op.lte]: yearEndStr },
                    end_date: { [Op.gte]: yearStartStr }
                }
            });

            let daysUsed = 0;
            usedLeaves.forEach(leave => {
                const clamped = clampRangeToYear(leave.start_date, leave.end_date, yearStartStr, yearEndStr);
                if (!clamped) return;
                let days = calculateLeaveDays(clamped[0], clamped[1], yearHolidays);
                if (leave.is_half_day && days > 0) {
                    days -= 0.5;
                }
                daysUsed += days;
            });

            const balance = Math.max(0, ult.days_allowed - daysUsed);

            balances.push({
                id: leaveType.id,
                name: leaveType.name,
                total_days: ult.days_allowed,
                used: daysUsed,
                balance: balance
            });

            console.log(`[BALANCE] (${targetYear}) ${leaveType.name}: used=${daysUsed}, allowed=${ult.days_allowed}, balance=${balance}`);
        }

        res.status(200).send({
            leaveTypes: balances,
            year: targetYear
        });
    } catch (error) {
        console.error('[BALANCE] Error fetching user leave balance:', error);
        res.status(500).send({ message: "Error fetching leave balance.", error: error.message });
    }
};

// Get who is on leave today and tomorrow
exports.getOnLeaveStatus = async (req, res) => {
    try {
        const Role = db.roles;

        const currentUser = await Staff.findByPk(req.userId);
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        if (!userRole || userRole.can_approve_leave === 'none') {
            return res.status(403).send({ message: "You don't have permission to view leave status." });
        }

        const canViewAll = userRole.can_approve_leave === 'all';

        // Build user filter based on permission
        let userWhere = { active: 1 };
        if (!canViewAll) {
            const subordinates = await Staff.findAll({
                attributes: ['staffid'],
                where: { approving_manager_id: req.userId, active: 1 },
                raw: true
            });
            const subordinateIds = subordinates.map(s => s.staffid);
            if (subordinateIds.length === 0) {
                return res.status(200).send({ today: [], tomorrow: [] });
            }
            userWhere.staffid = { [Op.in]: subordinateIds };
        }

        // Compute today and tomorrow as YYYY-MM-DD in app timezone
        const tz = await getAppTimezone();
        const timeFormatSetting = await getAppTimeFormat();
        const toDateStr = (d) => new Intl.DateTimeFormat('en-US', {
            timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(d).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});

        const todayParts = toDateStr(new Date());
        const todayStr = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;

        const tomorrowDate = new Date();
        tomorrowDate.setDate(tomorrowDate.getDate() + 1);
        const tomorrowParts = toDateStr(tomorrowDate);
        const tomorrowStr = `${tomorrowParts.year}-${tomorrowParts.month}-${tomorrowParts.day}`;

        const buildLeaveQuery = (dateStr) => LeaveRequest.findAll({
            where: {
                status: 'Approved',
                start_date: { [Op.lte]: dateStr },
                end_date: { [Op.gte]: dateStr }
            },
            include: [
                {
                    model: Staff,
                    as: 'user',
                    attributes: ['staffid', 'firstname', 'lastname', 'email'],
                    where: userWhere
                },
                {
                    model: Staff,
                    as: 'approver',
                    attributes: ['staffid', 'firstname', 'lastname'],
                    required: false
                }
            ],
            order: [['start_date', 'ASC']]
        });

        const buildTimeOffQuery = (dateStr) => TimeOffRequest.findAll({
            where: {
                status: 'Approved',
                date: dateStr
            },
            include: [
                {
                    model: Staff,
                    as: 'user',
                    attributes: ['staffid', 'firstname', 'lastname', 'email'],
                    where: userWhere
                },
                {
                    model: Staff,
                    as: 'approver',
                    attributes: ['staffid', 'firstname', 'lastname'],
                    required: false
                }
            ],
            order: [['start_time', 'ASC']]
        });

        const [todayLeaves, tomorrowLeaves, todayTimeOffs, tomorrowTimeOffs] = await Promise.all([
            buildLeaveQuery(todayStr),
            buildLeaveQuery(tomorrowStr),
            buildTimeOffQuery(todayStr),
            buildTimeOffQuery(tomorrowStr)
        ]);

        const formatLeave = (leave) => ({
            id: leave.id,
            staff_id: leave.staff_id,
            name: leave.user ? `${leave.user.firstname} ${leave.user.lastname}` : 'Unknown',
            email: leave.user?.email,
            leave_type: leave.leave_type,
            start_date: leave.start_date,
            end_date: leave.end_date,
            is_half_day: leave.is_half_day,
            is_time_off: false,
            reason: leave.reason,
            approved_by: leave.approver ? `${leave.approver.firstname} ${leave.approver.lastname}` : null
        });

        const formatTimeOff = (timeOff) => {
            const formatTime = (timeStr) => {
                if (!timeStr) return '';
                const parts = timeStr.split(':');
                if (parts.length < 2) return timeStr;
                
                let hours = parseInt(parts[0], 10);
                const minutes = parts[1];
                
                if (timeFormatSetting === '12h') {
                    const ampm = hours >= 12 ? 'PM' : 'AM';
                    hours = hours % 12;
                    hours = hours ? hours : 12; // the hour '0' should be '12'
                    return `${hours}:${minutes} ${ampm}`;
                }
                
                // 24h format
                return `${parts[0]}:${parts[1]}`;
            };
            return {
                id: `to-${timeOff.id}`,
                staff_id: timeOff.staff_id,
                name: timeOff.user ? `${timeOff.user.firstname} ${timeOff.user.lastname}` : 'Unknown',
                email: timeOff.user?.email,
                leave_type: `Time Off (${formatTime(timeOff.start_time)} - ${formatTime(timeOff.end_time)})`,
                start_date: timeOff.date,
                end_date: timeOff.date,
                is_half_day: false,
                is_time_off: true,
                reason: timeOff.reason,
                approved_by: timeOff.approver ? `${timeOff.approver.firstname} ${timeOff.approver.lastname}` : null
            };
        };

        const combinedToday = [...todayLeaves.map(formatLeave), ...todayTimeOffs.map(formatTimeOff)];
        const combinedTomorrow = [...tomorrowLeaves.map(formatLeave), ...tomorrowTimeOffs.map(formatTimeOff)];

        res.status(200).send({
            today: combinedToday,
            tomorrow: combinedTomorrow,
            today_date: todayStr,
            tomorrow_date: tomorrowStr
        });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Get current user's leave balance (for mobile app)
exports.getMyLeaveBalance = async (req, res) => {
    try {
        const userId = req.userId;
        console.log(`[MY-BALANCE] Fetching leave balance for current user: ${userId}`);

        // Get user's gender
        const TblStaff = db.user;
        const user = await TblStaff.findByPk(userId);

        if (!user) {
            return res.status(404).send({
                message: "User not found."
            });
        }

        console.log(`[MY-BALANCE] User gender: ${user.gender}`);

        const appTz = await getAppTimezone();
        const currentYear = parseInt(String(getDateInTimezone(new Date(), appTz)).split('-')[0], 10);
        const yearStartStr = `${currentYear}-01-01`;
        const yearEndStr = `${currentYear}-12-31`;

        // Only consider leave types assigned to user in user_leave_types
        const UserLeaveType = db.user_leave_types;
        const assignedLeaveTypes = await UserLeaveType.findAll({
            where: { user_id: userId },
            include: [{ model: LeaveType, as: 'leave_type', where: { status: true } }]
        });

        const yearHolidays = await getActiveHolidaysSetForYear(currentYear);
        const balanceMap = {};
        for (const ult of assignedLeaveTypes) {
            const leaveType = ult.leave_type;
            // Gender restriction check
            if (leaveType.gender_restriction && leaveType.gender_restriction.length > 0 && !leaveType.gender_restriction.includes(user.gender)) {
                continue;
            }
            // Get approved/active leaves overlapping CURRENT YEAR (handles cross-year leaves)
            const usedLeaves = await LeaveRequest.findAll({
                where: {
                    staff_id: userId,
                    leave_type: leaveType.name,
                    status: { [Op.in]: ['Pending', 'Approved', 'Active'] },
                    start_date: { [Op.lte]: yearEndStr },
                    end_date: { [Op.gte]: yearStartStr }
                }
            });
            // Calculate total days used within current year
            let daysUsed = 0;
            usedLeaves.forEach(leave => {
                const clamped = clampRangeToYear(leave.start_date, leave.end_date, yearStartStr, yearEndStr);
                if (!clamped) return;
                let days = calculateLeaveDays(clamped[0], clamped[1], yearHolidays);
                if (leave.is_half_day && days > 0) {
                    days -= 0.5;
                }
                daysUsed += days;
            });
            const balance = Math.max(0, ult.days_allowed - daysUsed);
            balanceMap[leaveType.name] = balance;
            console.log(`[MY-BALANCE] ${leaveType.name}: balance=${balance}`);
        }
        res.status(200).send(balanceMap);
    } catch (error) {
        console.error('[MY-BALANCE] Error fetching user leave balance:', error);
        res.status(500).send({ message: "Error fetching leave balance.", error: error.message });
    }
};