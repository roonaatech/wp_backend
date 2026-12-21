const db = require("../models");
const TimeOffRequest = db.time_off_requests;
const AttendanceLog = db.attendance_logs;
const Staff = db.user;
const Setting = db.settings;
const { Op } = require("sequelize");
const { logActivity, getClientIp, getUserAgent } = require("../utils/activity.logger");
const emailService = require("../utils/email.service");
const hierarchyUtil = require("../utils/hierarchy.util");
const { getAttendanceConfig } = require("../utils/attendanceConfig");
const { isDateHoliday, toDateString } = require("../utils/holiday.helper");
const { checkTimeOffConflict } = require("../utils/eventOverlap.util");

// Helper to calculate hours difference
const calculateHours = (start, end) => {
    const formatTime = (t) => t.length === 5 ? `${t}:00` : t;
    const sTime = new Date(`1970-01-01T${formatTime(start)}`);
    const eTime = new Date(`1970-01-01T${formatTime(end)}`);
    return (eTime - sTime) / (1000 * 60 * 60);
};

// Helper to convert time string (HH:MM or HH:MM:SS) to total seconds
const toSeconds = (timeStr) => {
    if (!timeStr) return 0;
    const parts = String(timeStr).split(':').map(Number);
    return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
};

// Helper to format time string into 12-hour format with AM/PM
const formatTime12h = (timeStr) => {
    if (!timeStr) return '';
    const parts = String(timeStr).split(':');
    let h = parseInt(parts[0], 10);
    const m = parts[1] ? parts[1].padStart(2, '0') : '00';
    if (isNaN(h)) return timeStr;
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${String(h).padStart(2, '0')}:${m} ${ampm}`;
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

// Internal validation function for past days restriction
const validatePastDaysAllowed = async (dateStr) => {
    const pastDaysSetting = await Setting.findOne({ where: { key: 'time_off_past_days_allowed' } });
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
    if (dateStr < minDateStr) {
        return {
            valid: false,
            message: `Time-off cannot be requested for dates more than ${pastDaysAllowed} working day(s) in the past.`
        };
    }
    return { valid: true };
};

// Internal validation function for time-off hours
const validateTimeOffHours = async (staff_id, date, start_time, end_time, excludeId = null) => {
    const [attConfig, maxTimeOffSetting] = await Promise.all([
        getAttendanceConfig(),
        Setting.findOne({ where: { key: 'max_time_off_hours' } })
    ]);

    const maxHours = maxTimeOffSetting ? parseFloat(maxTimeOffSetting.value) : 4;
    const officeStartTime = attConfig?.startTime || '09:30';
    const officeEndTime = attConfig?.endTime || '18:30';

    const durationHours = calculateHours(start_time, end_time);

    if (durationHours <= 0) {
        return { valid: false, message: "End time must be after start time." };
    }

    // Ensure time-off request is strictly within configured office hours
    const startSec = toSeconds(start_time);
    const endSec = toSeconds(end_time);
    const officeStartSec = toSeconds(officeStartTime);
    const officeEndSec = toSeconds(officeEndTime);

    const officeStartFmt = formatTime12h(officeStartTime);
    const officeEndFmt = formatTime12h(officeEndTime);
    const reqStartFmt = formatTime12h(start_time);
    const reqEndFmt = formatTime12h(end_time);

    if (officeEndSec > officeStartSec) {
        if (startSec < officeStartSec) {
            return {
                valid: false,
                message: `Time-off start time (${reqStartFmt}) cannot be before office start time (${officeStartFmt}). Requests must start on or after office start time.`
            };
        }
        if (startSec >= officeEndSec) {
            return {
                valid: false,
                message: `Time-off start time (${reqStartFmt}) cannot be on or after office end time (${officeEndFmt}).`
            };
        }
        if (endSec <= officeStartSec || endSec > officeEndSec) {
            return {
                valid: false,
                message: `Time-off end time (${reqEndFmt}) must be within configured office hours (${officeStartFmt} - ${officeEndFmt}). Requests outside office hours are not allowed.`
            };
        }
    }

    if (durationHours > maxHours) {
        return {
            valid: false,
            message: `Time-off request of ${parseFloat(durationHours.toFixed(2))} hours exceeds the maximum allowance of ${maxHours} hours per day.`
        };
    }

    // Check total time-off hours for the day (including existing requests)
    const whereClause = {
        staff_id: staff_id,
        date: date,
        status: { [Op.in]: ['Pending', 'Approved'] }
    };

    if (excludeId) {
        whereClause.id = { [Op.ne]: excludeId };
    }

    const existingRequests = await TimeOffRequest.findAll({ where: whereClause });

    let totalExistingHours = 0;
    for (const request of existingRequests) {
        totalExistingHours += calculateHours(request.start_time, request.end_time);
    }

    const totalHoursWithThisRequest = totalExistingHours + durationHours;
    if (totalHoursWithThisRequest > maxHours) {
        return {
            valid: false,
            message: `This request would exceed the daily limit of ${maxHours} hours. You have already requested ${parseFloat(totalExistingHours.toFixed(2))} hours for ${date}. This request of ${parseFloat(durationHours.toFixed(2))} hours would total ${parseFloat(totalHoursWithThisRequest.toFixed(2))} hours.`
        };
    }

    return { valid: true, durationHours, maxHours, officeStartTime, officeEndTime };
};

// Apply for Time Off
exports.applyTimeOff = async (req, res) => {
    try {
        const { date, start_time, end_time, reason } = req.body;

        if (!date || !start_time || !end_time || !reason) {
            return res.status(400).send({ message: "Date, start time, end time, and reason are required!" });
        }

        // Validate that date is not a Sunday
        const dateParts = String(date).split('T')[0].split('-');
        const dateObj = new Date(parseInt(dateParts[0]), parseInt(dateParts[1]) - 1, parseInt(dateParts[2]));
        if (dateObj.getDay() === 0) {
            return res.status(400).send({ message: "Time-off requests cannot be submitted for Sundays." });
        }

        // Validate that date is not a company holiday
        const dateOnlyStr = toDateString(date);
        const holiday = await isDateHoliday(dateOnlyStr);
        if (holiday.isHoliday) {
            return res.status(400).send({ message: `Time-off cannot be requested on a company holiday (${holiday.holidayName}).` });
        }

        // Validate past date restriction for time-off applications
        const pastCheck = await validatePastDaysAllowed(dateOnlyStr);
        if (!pastCheck.valid) {
            return res.status(400).send({ message: pastCheck.message });
        }

        // Validate time format (HH:MM or HH:MM:SS)
        const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;
        const timeRegexWithSeconds = /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/;

        const isStartValid = timeRegex.test(start_time) || timeRegexWithSeconds.test(start_time);
        const isEndValid = timeRegex.test(end_time) || timeRegexWithSeconds.test(end_time);

        if (!isStartValid || !isEndValid) {
            return res.status(400).send({ message: "Invalid time format. Use HH:MM or HH:MM:SS." });
        }

        // Validate duration and daily limit
        const validation = await validateTimeOffHours(req.userId, date, start_time, end_time);
        if (!validation.valid) {
            return res.status(400).send({ message: validation.message });
        }

        const dateOnly = String(date).split('T')[0].split(' ')[0];

        // Check for conflicting events (Leave applied, Live On-Duty, Existing On-Duty, or Existing Time-Off)
        const conflictCheck = await checkTimeOffConflict(req.userId, dateOnly);
        if (conflictCheck.conflict) {
            return res.status(400).send({ message: conflictCheck.message });
        }

        // Check for overlapping Time-Off requests
        const overlappingRequest = await TimeOffRequest.findOne({
            where: {
                staff_id: req.userId,
                date: date,
                status: { [Op.in]: ['Pending', 'Approved'] },
                [Op.or]: [
                    {
                        start_time: { [Op.lte]: start_time },
                        end_time: { [Op.gte]: start_time }
                    },
                    {
                        start_time: { [Op.lte]: end_time },
                        end_time: { [Op.gte]: end_time }
                    },
                    {
                        start_time: { [Op.gte]: start_time },
                        end_time: { [Op.lte]: end_time }
                    }
                ]
            }
        });

        if (overlappingRequest) {
            return res.status(409).send({
                message: `You already have a time-off request on ${date} from ${overlappingRequest.start_time} to ${overlappingRequest.end_time} that overlaps with the selected times.`,
            });
        }

        const timeOff = await TimeOffRequest.create({
            staff_id: req.userId,
            date,
            start_time,
            end_time,
            reason
        });

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: 'CREATE',
            entity: 'TimeOffRequest',
            entity_id: timeOff.id,
            affected_user_id: req.userId,
            description: `Applied for Time-Off on ${date} from ${start_time} to ${end_time}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Send Email Notifications
        try {
            const user = await Staff.findByPk(req.userId);
            let manager = null;

            if (user && user.approving_manager_id) {
                manager = await Staff.findByPk(user.approving_manager_id);
                if (manager && manager.email) {
                    await emailService.sendTemplateEmail(manager.email, "timeoff_applied", {
                        user_name: `${user.firstname} ${user.lastname}`,
                        date: date,
                        start_time: start_time,
                        end_time: end_time,
                        reason: reason
                    });
                    
                    // Check if manager is on leave, notify next level
                    await hierarchyUtil.notifyNextLevelIfManagerOnLeave(manager, user, 'time_off', {
                        date: date,
                        start_time: start_time,
                        end_time: end_time,
                        reason: reason
                    });
                }
            }

            // Send Confirmation Email to Applicant
            if (user && user.email) {
                const managerEmail = (manager && manager.email) ? manager.email : null;
                await emailService.sendTemplateEmail(user.email, "timeoff_applied_confirmation", {
                    user_name: `${user.firstname} ${user.lastname}`,
                    date: date,
                    start_time: start_time,
                    end_time: end_time,
                    reason: reason
                }, managerEmail);
            }
        } catch (emailErr) {
            console.error("Failed to send email:", emailErr);
        }

        res.status(201).send({ message: "Time-Off applied successfully!", timeOff });
    } catch (err) {
        console.error('[TimeOff Controller] Error applying for time-off:', err.message);
        res.status(500).send({ message: "An error occurred while applying for time-off." });
    }
};

// Update Time-Off Details (by User)
exports.updateTimeOffDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const { date, start_time, end_time, reason } = req.body;

        const timeOff = await TimeOffRequest.findByPk(id);

        if (!timeOff) {
            return res.status(404).send({ message: "Time-Off request not found." });
        }

        if (timeOff.staff_id !== req.userId) {
            return res.status(403).send({ message: "Unauthorized to update this request." });
        }

        if (timeOff.status !== 'Pending') {
            return res.status(400).send({ message: "Cannot update a request that has already been processed." });
        }

        // Validate that updated date is not a Sunday or company holiday
        if (date) {
            const dateParts = String(date).split('T')[0].split('-');
            const dateObj = new Date(parseInt(dateParts[0]), parseInt(dateParts[1]) - 1, parseInt(dateParts[2]));
            if (dateObj.getDay() === 0) {
                return res.status(400).send({ message: "Time-off requests cannot be submitted for Sundays." });
            }
            const dateOnlyStr = toDateString(date);
            const holiday = await isDateHoliday(dateOnlyStr);
            if (holiday.isHoliday) {
                return res.status(400).send({ message: `Time-off cannot be requested on a company holiday (${holiday.holidayName}).` });
            }

            const pastCheck = await validatePastDaysAllowed(dateOnlyStr);
            if (!pastCheck.valid) {
                return res.status(400).send({ message: pastCheck.message });
            }
        }

        // Validate time format (HH:MM)
        if (start_time || end_time) {
            const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;
            const timeRegexWithSeconds = /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/;

            if (start_time && !timeRegex.test(start_time) && !timeRegexWithSeconds.test(start_time)) {
                return res.status(400).send({ message: "Invalid start time format." });
            }
            if (end_time && !timeRegex.test(end_time) && !timeRegexWithSeconds.test(end_time)) {
                return res.status(400).send({ message: "Invalid end time format." });
            }
        }

        // Validate updated duration and daily limit if time or date is changing
        const newDate = date || timeOff.date;
        const newStart = start_time || timeOff.start_time;
        const newEnd = end_time || timeOff.end_time;

        if (date || start_time || end_time) {
            const checkDate = String(newDate).split('T')[0].split(' ')[0];

            const validation = await validateTimeOffHours(req.userId, newDate, newStart, newEnd, id);
            if (!validation.valid) {
                return res.status(400).send({ message: validation.message });
            }

            // Check for conflicting events (Leave applied, Live On-Duty, Existing On-Duty, or Existing Time-Off)
            const conflictCheck = await checkTimeOffConflict(req.userId, checkDate, id);
            if (conflictCheck.conflict) {
                return res.status(400).send({ message: conflictCheck.message });
            }

            // Check for overlapping Time-Off requests (excluding current one)
            const overlappingRequest = await TimeOffRequest.findOne({
                where: {
                    id: { [Op.ne]: id },
                    staff_id: req.userId,
                    date: newDate,
                    status: { [Op.in]: ['Pending', 'Approved'] },
                    [Op.or]: [
                        {
                            start_time: { [Op.lte]: newStart },
                            end_time: { [Op.gte]: newStart }
                        },
                        {
                            start_time: { [Op.lte]: newEnd },
                            end_time: { [Op.gte]: newEnd }
                        },
                        {
                            start_time: { [Op.gte]: newStart },
                            end_time: { [Op.lte]: newEnd }
                        }
                    ]
                }
            });

            if (overlappingRequest) {
                return res.status(409).send({
                    message: `This updated request overlaps with an existing time-off request on ${newDate} from ${overlappingRequest.start_time} to ${overlappingRequest.end_time}.`,
                });
            }
        }

        // Update fields if provided
        if (date) timeOff.date = date;
        if (start_time) timeOff.start_time = start_time;
        if (end_time) timeOff.end_time = end_time;
        if (reason) timeOff.reason = reason;

        await timeOff.save();

        await logActivity({
            admin_id: req.userId,
            action: 'UPDATE',
            entity: 'TimeOffRequest',
            entity_id: id,
            affected_user_id: req.userId,
            description: `Updated Time-Off request details for ${timeOff.date}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({ message: "Time-Off updated successfully!", timeOff });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};
exports.updateTimeOffStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, rejection_reason } = req.body;

        const timeOff = await TimeOffRequest.findByPk(id);
        if (!timeOff) {
            return res.status(404).send({ message: "Time-Off request not found." });
        }

        // Validate user has permission to approve time-off requests
        const User = db.user;
        const currentUser = await User.findByPk(req.userId);
        const Role = db.roles;
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        if (!userRole || !userRole.can_approve_timeoff || userRole.can_approve_timeoff === 'none') {
            return res.status(403).send({ message: "You don't have permission to approve time-off requests." });
        }

        // Prevent self-approval (Send 400 to show toast without logging out)
        if (Number(timeOff.staff_id) === Number(req.userId)) {
            const User = db.user;
            let managerInfo = '';
            if (currentUser.approving_manager_id) {
                const manager = await User.findByPk(currentUser.approving_manager_id, {
                    attributes: ['firstname', 'lastname']
                });
                if (manager) {
                    managerInfo = ` Please contact ${manager.firstname} ${manager.lastname} for approval.`;
                }
            }
            return res.status(400).send({ message: `You cannot approve or reject your own requests.${managerInfo}` });
        }

        const requestingUser = await User.findByPk(timeOff.staff_id);

        // Prevent lower member from approving requests of higher role member
        if (requestingUser && requestingUser.role) {
            const requestingUserRole = await Role.findByPk(requestingUser.role);
            if (requestingUserRole && userRole.hierarchy_level > requestingUserRole.hierarchy_level) {
                return res.status(400).send({ message: "You cannot approve or reject requests from a higher role member." });
            }
        }

        // If permission is 'subordinates', validate the request is from a subordinate
        if (userRole.can_approve_timeoff === 'subordinates') {
            if (!requestingUser || requestingUser.approving_manager_id !== req.userId) {
                return res.status(400).send({ message: "You can only approve time-off requests from your direct subordinates." });
            }
        }

        const oldStatus = timeOff.status;

        if (!['Approved', 'Rejected', 'Pending'].includes(status)) {
            return res.status(400).send({ message: "Invalid status!" });
        }

        timeOff.status = status;
        if (status === 'Pending') {
            timeOff.manager_id = null;
            timeOff.rejection_reason = null;
        } else {
            timeOff.manager_id = req.userId;
            if (status === 'Rejected') {
                timeOff.rejection_reason = rejection_reason;
            } else {
                timeOff.rejection_reason = null;
            }
        }

        await timeOff.save();

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: status === 'Approved' ? 'APPROVE' : (status === 'Rejected' ? 'REJECT' : 'UPDATE'),
            entity: 'TimeOffRequest',
            entity_id: timeOff.id,
            affected_user_id: timeOff.staff_id,
            old_values: { status: oldStatus },
            new_values: { status: status, rejection_reason: rejection_reason || null },
            description: `${status} Time-Off request for ${timeOff.date}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Send Email Notification on Approved/Rejected
        try {
            if (requestingUser && requestingUser.email && (status === 'Approved' || status === 'Rejected')) {
                const approver = await Staff.findByPk(req.userId, { attributes: ['email'] });
                const managerEmail = approver && approver.email ? approver.email : null;
                const templateSlug = status === 'Approved' ? 'timeoff_approved' : 'timeoff_rejected';

                emailService.sendTemplateEmail(requestingUser.email, templateSlug, {
                    user_name: `${requestingUser.firstname} ${requestingUser.lastname}`,
                    date: timeOff.date,
                    start_time: timeOff.start_time,
                    end_time: timeOff.end_time,
                    reason: timeOff.reason || "",
                    rejection_reason: rejection_reason || ""
                }, managerEmail);
            }
        } catch (emailErr) {
            console.error("Failed to send time-off status email:", emailErr);
        }

        res.status(200).send({ message: `Time-Off ${status} successfully!`, timeOff });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Delete Time Off Request
exports.deleteTimeOff = async (req, res) => {
    try {
        const { id } = req.params;
        const timeOff = await TimeOffRequest.findByPk(id);

        if (!timeOff) {
            return res.status(404).send({ message: "Time-Off request not found." });
        }

        if (timeOff.staff_id !== req.userId) {
            return res.status(403).send({ message: "Unauthorized to delete this request." });
        }

        if (timeOff.status !== 'Pending') {
            return res.status(400).send({ message: "Cannot delete a processed request." });
        }

        await timeOff.destroy();

        await logActivity({
            admin_id: req.userId,
            action: 'DELETE',
            entity: 'TimeOffRequest',
            entity_id: id,
            affected_user_id: req.userId,
            description: `Deleted Time-Off request on ${timeOff.date}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({ message: "Time-Off request deleted successfully." });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

// Get My Time Off Requests
exports.getMyTimeOffRequests = async (req, res) => {
    try {
        const requests = await TimeOffRequest.findAll({
            where: { staff_id: req.userId },
            order: [['date', 'DESC'], ['start_time', 'DESC']]
        });
        res.status(200).send(requests);
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};
