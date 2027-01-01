const db = require("../models");
const bcrypt = require("bcryptjs");
const TblStaff = db.user;
const OnDutyLog = db.on_duty_logs;
const TimeOffRequest = db.time_off_requests;
const Approval = db.approvals;
const { logActivity, getClientIp, getUserAgent } = require("../utils/activity.logger");
const Op = db.Sequelize.Op;
const Setting = db.settings;
const emailService = require("../utils/email.service");
const birthdayUtil = require("../utils/birthday.util");
const anniversaryUtil = require("../utils/anniversary.util");
const deviceSecurity = require("../services/device_security.service");
const { normalizeWorkMode } = require("../utils/workmode.util");
const { normalizeEmploymentType } = require("../utils/employmentType.util");
const { getActiveHolidaysSetForYear, getActiveHolidaysMap, toDateString } = require("../utils/holiday.helper");
const { isAttendanceModuleEnabled } = require("../middleware/moduleGuard");

// Helper to get application timezone
const getAppTimezone = async () => {
    try {
        const tzSetting = await Setting.findOne({ where: { key: 'application_timezone' } });
        return tzSetting ? tzSetting.value : 'Asia/Kolkata';
    } catch (e) {
        return 'Asia/Kolkata';
    }
};

/**
 * Converts a "local" date string (YYYY-MM-DD) into UTC bounds [start, end]
 * matching that full day in the target timezone.
 */
const getUTCBounds = (dateStr, tz) => {
    // Treat dateStr as the start of the day in the target timezone
    // We create a date string that specifies the timezone to force correct parsing
    const start = new Date(new Date(`${dateStr}T00:00:00`).toLocaleString('en-US', { timeZone: tz }));
    // However, the above 'toLocaleString' trick is often for the current system.

    // Better way using Intl:
    const year = parseInt(dateStr.substring(0, 4));
    const month = parseInt(dateStr.substring(5, 7));
    const day = parseInt(dateStr.substring(8, 10));

    // We want a UTC date which, when formatted in 'tz', results in 'dateStr 00:00:00'
    // To find this exactly without moment, we can use the offset.
    const getOffsetMinutes = (date, timezone) => {
        const loc = date.toLocaleString('en-US', { timeZone: timezone, hour12: false });
        // parse the loc string "MM/DD/YYYY, HH:mm:ss"
        const [dPart, tPart] = loc.split(', ');
        const [m, d, y] = dPart.split('/').map(Number);
        const [hh, mm, ss] = tPart.split(':').map(Number);
        const locDate = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
        return (locDate.getTime() - date.getTime()) / 60000;
    };

    // Estimate UTC start (local midnight - 14h to be safe for any TZ)
    let utcDate = new Date(Date.UTC(year, month - 1, day));
    const offset = getOffsetMinutes(utcDate, tz);

    const startUTC = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0) - (offset * 60000));
    const endUTC = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - (offset * 60000));

    return [startUTC, endUTC];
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

// Helper to get date-only string in app timezone (YYYY-MM-DD)
const getDateInTimezone = (dateObj, tz) => {
    const formatted = formatDateInTimezone(dateObj, tz);
    return formatted ? formatted.split(' ')[0] : null;
};

exports.getIncompleteProfiles = async (req, res) => {
    try {
        const incompleteUsers = await TblStaff.findAll({
            where: {
                [Op.or]: [
                    { role: 0 },
                    { role: null },
                    { gender: null },
                    { gender: '' }
                ],
                active: 1 // Only check active users
            },
            attributes: ['staffid', 'firstname', 'lastname', 'email', 'role', 'gender']
        });

        res.status(200).send(incompleteUsers);
    } catch (err) {
        res.status(500).send({
            message: err.message || "Some error occurred while retrieving incomplete profiles."
        });
    }
};

exports.createUser = async (req, res) => {
    const { firstname, lastname, email, secondary_email, password, role, approving_manager_id, gender, work_mode, hybrid_office_days, employment_type } = req.body;

    // Validate input
    if (!firstname || !lastname || !email || !password || !role || !gender || !approving_manager_id) {
        return res.status(400).send({
            message: "All fields (firstname, lastname, email, password, role, gender, reporting manager) are required."
        });
    }

    const roleInt = parseInt(role);
    if (isNaN(roleInt) || roleInt === 0) {
        return res.status(400).send({ message: "Invalid Role value." });
    }

    try {
        // Get current user's role to check hierarchy
        const Role = db.roles;
        const currentUser = await TblStaff.findByPk(req.userId);
        const currentUserRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        // Get the role being assigned to check hierarchy
        const newRole = await Role.findByPk(roleInt);
        if (!newRole) {
            return res.status(400).send({
                message: "Invalid role specified."
            });
        }

        // Hierarchy check: users can only create users with LOWER authority (higher hierarchy_level)
        // Exception: Super Admin (level 0) can create any role
        if (currentUserRole) {
            const currentLevel = currentUserRole.hierarchy_level;
            const newRoleLevel = newRole.hierarchy_level;

            if (currentLevel > 0 && newRoleLevel <= currentLevel) {
                return res.status(403).send({
                    message: `You don't have permission to create users with ${newRole.display_name} role.`
                });
            }
        }

        // Reporting Manager is mandatory for all users
        if (!approving_manager_id) {
            return res.status(400).send({
                message: "Reporting Manager is required."
            });
        }

        // Check if email already exists
        const existingUser = await TblStaff.findOne({ where: { email: email } });
        if (existingUser) {
            return res.status(409).send({
                message: "Email already exists."
            });
        }

        // Parse work mode and hybrid days
        const selectedWorkMode = normalizeWorkMode(work_mode);
        const selectedEmploymentType = normalizeEmploymentType(employment_type);
        let validHybridDays = null;
        if (selectedWorkMode === 'Hybrid') {
            const allowedDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            let rawDays = hybrid_office_days;
            if (typeof rawDays === 'string') {
                try {
                    rawDays = JSON.parse(rawDays);
                } catch {
                    rawDays = rawDays.split(',').map(s => s.trim());
                }
            }
            if (Array.isArray(rawDays)) {
                validHybridDays = rawDays.filter(d => allowedDays.includes(d));
            } else {
                validHybridDays = [];
            }
        }

        // Hash password
        const hashedPassword = bcrypt.hashSync(password, 8);

        // Create new user
        const newUser = await TblStaff.create({
            firstname: firstname,
            lastname: lastname,
            email: email,
            secondary_email: secondary_email || null,
            password: hashedPassword,
            role: roleInt,
            approving_manager_id: approving_manager_id ? parseInt(approving_manager_id) : null,
            gender: gender,
            work_mode: selectedWorkMode,
            hybrid_office_days: validHybridDays,
            employment_type: selectedEmploymentType,
            active: 1
        });

        // Assign default leave types to user
        const LeaveType = db.leave_types;
        const UserLeaveType = db.user_leave_types;
        const defaultLeaveTypes = await LeaveType.findAll({ where: { status: true } });
        const userLeaveTypes = defaultLeaveTypes.map(lt => ({
            user_id: newUser.staffid,
            leave_type_id: lt.id,
            days_allowed: lt.days_allowed,
            days_used: 0
        }));
        await UserLeaveType.bulkCreate(userLeaveTypes);

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: 'CREATE',
            entity: 'User',
            entity_id: newUser.staffid,
            affected_user_id: newUser.staffid,
            description: `Created user account for ${newUser.firstname} ${newUser.lastname}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(201).send({
            message: "User created successfully.",
            user: {
                staffid: newUser.staffid,
                firstname: newUser.firstname,
                lastname: newUser.lastname,
                email: newUser.email,
                secondary_email: newUser.secondary_email,
                role: newUser.role,
                userid: newUser.userid,
                approving_manager_id: newUser.approving_manager_id,
                gender: newUser.gender,
                work_mode: newUser.work_mode,
                hybrid_office_days: newUser.hybrid_office_days,
                active: newUser.active
            }
        });
    } catch (err) {
        res.status(500).send({
            message: err.message || "Some error occurred while creating user."
        });
    }
};

exports.updateUser = async (req, res) => {
    const { id } = req.params;
    const { firstname, lastname, email, secondary_email, password, role, approving_manager_id, gender, work_mode, hybrid_office_days, employment_type } = req.body;

    const isDeactivating = req.body.active === 0 || req.body.active === false || req.body.active === '0';

    // Validate input
    if (!isDeactivating) {
        if (!firstname || !lastname || !email || !role || !approving_manager_id) {
            return res.status(400).send({
                message: "Firstname, lastname, email, role, and reporting manager are required."
            });
        }

        // Prepare role and validate
        const roleInt = parseInt(role);
        if (isNaN(roleInt) || roleInt === 0) {
            return res.status(400).send({
                message: "Invalid Role value."
            });
        }

        // Reporting Manager is mandatory
        if (!approving_manager_id) {
            return res.status(400).send({
                message: "Reporting Manager is required."
            });
        }
    }

    try {
        // Get current user's role to check hierarchy
        const currentUser = await TblStaff.findByPk(req.userId);
        const Role = db.roles;
        const currentUserRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        // Get target user and their role
        const targetUser = await TblStaff.findByPk(id);
        if (!targetUser) {
            return res.status(404).send({
                message: "User not found."
            });
        }

        const targetUserRole = targetUser.role ? await Role.findByPk(targetUser.role) : null;

        // Check hierarchy: users can only edit users with HIGHER hierarchy level (lower authority)
        // Exception: Super Admin (level 0) can edit anyone
        // Exception: If current user is the approving manager of target user (same role reporting)
        if (currentUserRole && targetUserRole) {
            const currentLevel = currentUserRole.hierarchy_level;
            const targetLevel = targetUserRole.hierarchy_level;
            const isApprovingManager = targetUser.approving_manager_id === req.userId;

            // If current user is not super_admin (level 0), check hierarchy
            // Allow if same level AND current user is the approving manager
            if (currentLevel > 0 && targetLevel <= currentLevel) {
                // Exception: allow if same level and is approving manager
                if (!(targetLevel === currentLevel && isApprovingManager)) {
                    return res.status(403).send({
                        message: `You don't have permission to edit users with ${targetUserRole.display_name} role.`
                    });
                }
            }
        }

        const roleInt = isDeactivating ? (role ? parseInt(role) : targetUser.role) : parseInt(role);

        // Check role escalation: prevent assigning a role with equal or higher authority than current user
        // Exception: Super Admin (level 0) can assign any role
        let newRole = null;
        if (roleInt && roleInt > 0) {
            newRole = await Role.findByPk(roleInt);
            if (!newRole) {
                return res.status(400).send({
                    message: "Invalid role specified."
                });
            }
        } else if (!isDeactivating) {
            return res.status(400).send({
                message: "Invalid role specified."
            });
        }

        if (currentUserRole && newRole) {
            const currentLevel = currentUserRole.hierarchy_level;
            const newRoleLevel = newRole.hierarchy_level;

            if (currentLevel > 0 && newRoleLevel <= currentLevel) {
                return res.status(403).send({
                    message: `You don't have permission to assign ${newRole.display_name} role.`
                });
            }
        }

        // Check if new email is already used by another user
        if (email && email !== targetUser.email) {
            const existingUser = await TblStaff.findOne({ where: { email: email } });
            if (existingUser) {
                return res.status(409).send({
                    message: "Email already exists."
                });
            }
        }

        // Build update object
        const updateData = {
            firstname: firstname || targetUser.firstname,
            lastname: lastname || targetUser.lastname,
            email: email || targetUser.email,
            secondary_email: secondary_email !== undefined ? secondary_email : targetUser.secondary_email,
            role: roleInt || targetUser.role,
            approving_manager_id: approving_manager_id ? parseInt(approving_manager_id) : targetUser.approving_manager_id,
            gender: gender || targetUser.gender,
            active: req.body.active !== undefined ? req.body.active : targetUser.active
        };

        if (work_mode !== undefined) {
            const selectedWorkMode = normalizeWorkMode(work_mode);
            updateData.work_mode = selectedWorkMode;

            if (selectedWorkMode === 'Hybrid') {
                const allowedDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
                let rawDays = hybrid_office_days !== undefined ? hybrid_office_days : targetUser.hybrid_office_days;
                if (typeof rawDays === 'string') {
                    try {
                        rawDays = JSON.parse(rawDays);
                    } catch {
                        rawDays = rawDays.split(',').map(s => s.trim());
                    }
                }
                if (Array.isArray(rawDays)) {
                    updateData.hybrid_office_days = rawDays.filter(d => allowedDays.includes(d));
                } else {
                    updateData.hybrid_office_days = [];
                }
            } else {
                updateData.hybrid_office_days = null;
            }
        } else if (hybrid_office_days !== undefined && targetUser.work_mode === 'Hybrid') {
            const allowedDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            let rawDays = hybrid_office_days;
            if (typeof rawDays === 'string') {
                try {
                    rawDays = JSON.parse(rawDays);
                } catch {
                    rawDays = rawDays.split(',').map(s => s.trim());
                }
            }
            if (Array.isArray(rawDays)) {
                updateData.hybrid_office_days = rawDays.filter(d => allowedDays.includes(d));
            }
        }

        if (employment_type !== undefined) {
            const selectedEmpType = normalizeEmploymentType(employment_type);
            updateData.employment_type = selectedEmpType;
            if (targetUser.employment_type !== selectedEmpType) {
                changedFields.push(`Employment type changed from "${targetUser.employment_type || 'Full-time'}" to "${selectedEmpType}"`);
                oldValues.employment_type = targetUser.employment_type || 'Full-time';
                newValues.employment_type = selectedEmpType;
            }
        }

        // Capture old vs new diff before updating
        const changedFields = [];
        const oldValues = {};
        const newValues = {};

        // 1. Role
        if (updateData.role && Number(updateData.role) !== Number(targetUser.role)) {
            const oldRoleObj = targetUserRole || (targetUser.role ? await Role.findByPk(targetUser.role) : null);
            const newRoleObj = newRole || (updateData.role ? await Role.findByPk(updateData.role) : null);
            const oldRoleName = oldRoleObj ? (oldRoleObj.display_name || oldRoleObj.name) : `Role #${targetUser.role}`;
            const newRoleName = newRoleObj ? (newRoleObj.display_name || newRoleObj.name) : `Role #${updateData.role}`;
            changedFields.push(`Role changed from "${oldRoleName}" to "${newRoleName}"`);
            oldValues.role = oldRoleName;
            newValues.role = newRoleName;
        }

        // 2. Reporting Manager
        if (updateData.approving_manager_id && Number(updateData.approving_manager_id) !== Number(targetUser.approving_manager_id)) {
            const oldMgr = targetUser.approving_manager_id ? await TblStaff.findByPk(targetUser.approving_manager_id) : null;
            const newMgr = updateData.approving_manager_id ? await TblStaff.findByPk(updateData.approving_manager_id) : null;
            const oldMgrName = oldMgr ? `${oldMgr.firstname} ${oldMgr.lastname}` : 'None';
            const newMgrName = newMgr ? `${newMgr.firstname} ${newMgr.lastname}` : 'None';
            changedFields.push(`Reporting manager changed from "${oldMgrName}" to "${newMgrName}"`);
            oldValues.approving_manager = oldMgrName;
            newValues.approving_manager = newMgrName;
        }

        // 3. Work Mode & Hybrid Days
        if (updateData.work_mode && updateData.work_mode !== targetUser.work_mode) {
            changedFields.push(`Work mode changed from "${targetUser.work_mode || 'Office'}" to "${updateData.work_mode}"`);
            oldValues.work_mode = targetUser.work_mode || 'Office';
            newValues.work_mode = updateData.work_mode;
        }
        if (updateData.work_mode === 'Hybrid') {
            const oldDaysStr = Array.isArray(targetUser.hybrid_office_days) ? targetUser.hybrid_office_days.join(', ') : (targetUser.hybrid_office_days || 'None');
            const newDaysStr = Array.isArray(updateData.hybrid_office_days) ? updateData.hybrid_office_days.join(', ') : (updateData.hybrid_office_days || 'None');
            if (oldDaysStr !== newDaysStr) {
                changedFields.push(`Hybrid office days changed from [${oldDaysStr}] to [${newDaysStr}]`);
                oldValues.hybrid_office_days = oldDaysStr;
                newValues.hybrid_office_days = newDaysStr;
            }
        }

        // 4. Status (Active / Inactive)
        if (updateData.active !== undefined && Number(updateData.active) !== Number(targetUser.active)) {
            const oldStatus = Number(targetUser.active) === 1 ? 'Active' : 'Inactive';
            const newStatus = Number(updateData.active) === 1 ? 'Active' : 'Inactive';
            changedFields.push(`Account status changed from "${oldStatus}" to "${newStatus}"`);
            oldValues.active = oldStatus;
            newValues.active = newStatus;
        }

        // 5. Profile fields
        if (updateData.firstname && updateData.firstname !== targetUser.firstname) {
            changedFields.push(`First name changed from "${targetUser.firstname}" to "${updateData.firstname}"`);
            oldValues.firstname = targetUser.firstname;
            newValues.firstname = updateData.firstname;
        }
        if (updateData.lastname && updateData.lastname !== targetUser.lastname) {
            changedFields.push(`Last name changed from "${targetUser.lastname}" to "${updateData.lastname}"`);
            oldValues.lastname = targetUser.lastname;
            newValues.lastname = updateData.lastname;
        }
        if (updateData.email && updateData.email !== targetUser.email) {
            changedFields.push(`Email changed from "${targetUser.email}" to "${updateData.email}"`);
            oldValues.email = targetUser.email;
            newValues.email = updateData.email;
        }
        if (updateData.secondary_email !== undefined && updateData.secondary_email !== targetUser.secondary_email) {
            changedFields.push(`Secondary email updated`);
            oldValues.secondary_email = targetUser.secondary_email;
            newValues.secondary_email = updateData.secondary_email;
        }
        if (updateData.gender && updateData.gender !== targetUser.gender) {
            changedFields.push(`Gender changed from "${targetUser.gender}" to "${updateData.gender}"`);
            oldValues.gender = targetUser.gender;
            newValues.gender = updateData.gender;
        }
        if (password) {
            changedFields.push(`Password reset by administrator`);
            newValues.password_changed = true;
        }

        // Only update password if provided
        if (password) {
            updateData.password = bcrypt.hashSync(password, 8);
        }

        const previousManagerId = targetUser.approving_manager_id;

        // Update user
        const updatedUser = await targetUser.update(updateData);

        // Notify employee and new manager if reporting manager changed
        if (updatedUser.approving_manager_id && parseInt(previousManagerId || 0, 10) !== parseInt(updatedUser.approving_manager_id, 10)) {
            const { notifyManagerChange } = require('../utils/seed_manager_change_templates');
            notifyManagerChange({
                employee: updatedUser,
                oldManagerId: previousManagerId,
                newManagerId: updatedUser.approving_manager_id,
                changedByUserId: req.userId
            });
        }

        // If the user's onboarding was pending HR approval and role is now assigned, complete onboarding status
        if (updateData.role && updateData.approving_manager_id) {
            try {
                const EmployeeProfile = db.employee_profiles;
                const profile = await EmployeeProfile.findOne({ where: { staff_id: targetUser.staffid } });
                if (profile && (profile.onboarding_status === 'Pending_HR_Approval' || profile.onboarding_status === 'Pending_Candidate')) {
                    if (profile.consent_given || profile.signature_path) {
                        await profile.update({ onboarding_status: 'Completed' });
                    }
                }
            } catch (profErr) {
                console.error('Error updating profile onboarding status in updateUser:', profErr);
            }
        }

        const logDesc = changedFields.length > 0 
            ? `Updated staff profile for ${updatedUser.firstname} ${updatedUser.lastname}: ${changedFields.join('; ')}`
            : `Updated user account for ${updatedUser.firstname} ${updatedUser.lastname}`;

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: 'UPDATE',
            entity: 'User',
            entity_id: updatedUser.staffid,
            affected_user_id: updatedUser.staffid,
            description: logDesc,
            old_values: Object.keys(oldValues).length > 0 ? oldValues : null,
            new_values: Object.keys(newValues).length > 0 ? newValues : null,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.send({
            message: "User updated successfully.",
            user: {
                staffid: updatedUser.staffid,
                firstname: updatedUser.firstname,
                lastname: updatedUser.lastname,
                email: updatedUser.email,
                secondary_email: updatedUser.secondary_email,
                role: updatedUser.role,
                userid: updatedUser.userid,
                approving_manager_id: updatedUser.approving_manager_id,
                gender: updatedUser.gender,
                work_mode: updatedUser.work_mode,
                hybrid_office_days: updatedUser.hybrid_office_days,
                active: updatedUser.active
            }
        });
    } catch (err) {
        console.error('Error updating user:', err);
        res.status(500).send({
            message: err.message || "Error updating user."
        });
    }
};

// Reset user password (Admin only)
exports.resetUserPassword = async (req, res) => {
    try {
        const userId = req.params.id;
        const { newPassword } = req.body;

        // Verify admin permission using role's can_manage_users flag
        const currentUser = await TblStaff.findByPk(req.userId);
        if (!currentUser) {
            return res.status(403).send({
                message: "Access denied. User not found."
            });
        }

        // Check if user has admin permission (can_manage_users) - role-based only
        const Role = db.roles;
        const userRole = await Role.findByPk(currentUser.role);
        const hasAdminPermission = userRole && (userRole.can_manage_users === 'all' || userRole.can_manage_users === 'subordinates');

        if (!hasAdminPermission) {
            return res.status(403).send({
                message: "Access denied. Only users with management permissions can reset passwords."
            });
        }

        // Validate new password
        if (!newPassword || newPassword.length < 6) {
            return res.status(400).send({
                message: "Password must be at least 6 characters long."
            });
        }

        // Find the user to update
        const user = await TblStaff.findByPk(userId);
        if (!user) {
            return res.status(404).send({
                message: "User not found."
            });
        }

        // Check hierarchy: users can only reset password for users with HIGHER hierarchy level (lower authority)
        // Exception: If current user is the approving manager of target user (same role reporting)
        const targetUserRole = user.role ? await Role.findByPk(user.role) : null;
        if (userRole && targetUserRole) {
            const currentLevel = userRole.hierarchy_level;
            const targetLevel = targetUserRole.hierarchy_level;
            const isApprovingManager = user.approving_manager_id === req.userId;

            // If current user is not super_admin (level 0), check hierarchy
            // Allow if same level AND current user is the approving manager
            if (currentLevel > 0 && targetLevel <= currentLevel) {
                // Exception: allow if same level and is approving manager
                if (!(targetLevel === currentLevel && isApprovingManager)) {
                    return res.status(403).send({
                        message: `You don't have permission to reset password for users with ${targetUserRole.display_name} role.`
                    });
                }
            }
        }

        // Hash the new password
        const hashedPassword = bcrypt.hashSync(newPassword, 8);

        // Update the password and reset last_login to null to force first-time flow
        await user.update({
            password: hashedPassword,
            is_temporary_password: true,
            last_login: null
        });

        // Send email with new temporary password
        try {
            const appUrl = req.headers.origin || "http://localhost:5173";
            const emailSubject = "WorkPulse Account Security - Password Reset";
            const emailBody = `
                <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 30px; border: 1px solid #f1f5f9; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); background-color: #ffffff;">
                    <div style="text-align: center; margin-bottom: 30px;">
                        <h1 style="color: #4f46e5; margin: 0; font-size: 28px; font-weight: 800; letter-spacing: -0.05em;">WorkPulse</h1>
                        <p style="color: #64748b; font-size: 14px; margin-top: 5px;">Secure Attendance & Identity Services</p>
                    </div>
                    <div style="background-color: #faf5ff; border: 1px solid #f3e8ff; border-radius: 12px; padding: 20px; margin-bottom: 25px;">
                        <h2 style="color: #581c87; margin-top: 0; font-size: 18px; font-weight: 700;">Password Reset Notification</h2>
                        <p style="color: #6b21a8; font-size: 14px; line-height: 1.5; margin-bottom: 0;">
                            Your WorkPulse account password has been reset by an Administrator. You must use the temporary credentials below to log in, verify your security declaration, and set your new permanent password.
                        </p>
                    </div>
                    <div style="margin-bottom: 25px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px;">
                        <h3 style="color: #1e293b; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Your Temporary Login Credentials</h3>
                        <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; width: 120px; font-weight: 500;">Primary Email:</td>
                                <td style="padding: 6px 0; color: #1e293b; font-weight: 600;">${user.email}</td>
                            </tr>
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Temp Password:</td>
                                <td style="padding: 6px 0; color: #e11d48; font-family: monospace; font-weight: 700; font-size: 15px;">${newPassword}</td>
                            </tr>
                        </table>
                    </div>
                    <div style="text-align: center; margin: 35px 0;">
                        <a href="${appUrl}/login" style="background-color: #4f46e5; color: #ffffff; padding: 14px 30px; font-weight: 700; font-size: 14px; text-decoration: none; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(79, 70, 229, 0.25); display: inline-block;">Log In & Reset Password</a>
                    </div>
                    <div style="border-top: 1px solid #f1f5f9; padding-top: 20px; text-align: center; font-size: 11px; color: #94a3b8;">
                        <p style="margin: 0;">If you did not request this password reset, please contact the IT Security Department immediately.</p>
                        <p style="margin: 5px 0 0;">WorkPulse Security Team © 2026</p>
                    </div>
                </div>
            `;
            await emailService.sendEmail(user.email, emailSubject, emailBody);
        } catch (emailErr) {
            console.error("[EmailService] Failed to send password reset notification email:", emailErr);
        }

        // Log the activity
        await logActivity({
            admin_id: req.userId,
            action: 'PASSWORD_RESET',
            entity: 'User',
            entity_id: userId,
            affected_user_id: userId,
            description: `Admin ${currentUser.firstname} ${currentUser.lastname} reset password for ${user.firstname} ${user.lastname}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.send({
            message: "Password reset successfully and email notification sent."
        });
    } catch (err) {
        res.status(500).send({
            message: err.message || "Error resetting password."
        });
    }
};

exports.getAllUsers = async (req, res) => {
    try {
        const EmployeeProfile = db.employee_profiles;
        // Get current user's role to determine filtering
        const currentUser = await TblStaff.findByPk(req.userId);
        const Role = db.roles;
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        // Check both manage and view permissions for "all" access
        const canManageAllUsers = userRole && userRole.can_manage_users === 'all';
        const canViewAllUsers = userRole && userRole.can_view_users === 'all';
        const canViewAllReports = userRole && userRole.can_view_reports === 'all';
        const hasAllUsersAccess = canManageAllUsers || canViewAllUsers || canViewAllReports;

        // Check subordinates-level access
        const canManageSubordinates = userRole && userRole.can_manage_users === 'subordinates';
        const canViewSubordinates = userRole && userRole.can_view_users === 'subordinates';
        const hasSubordinatesAccess = canManageSubordinates || canViewSubordinates;

        // Pagination parameters
        const page = req.query.page ? parseInt(req.query.page) : 1;
        let limit = 10;
        let offset = 0;

        if (req.query.limit === 'all') {
            limit = null;
        } else if (req.query.limit) {
            limit = parseInt(req.query.limit);
        }

        if (limit) {
            offset = (page - 1) * limit;
        }

        // Search & Filter parameters
        const search = req.query.search || '';
        const status = req.query.status || 'all';
        const letter = req.query.letter || '';
        const role = req.query.role || ''; // Comma-separated role ids
        const userType = req.query.userType || ''; // 'workpulse' or 'external'
        const manager = req.query.manager || ''; // Selected manager id
        const workMode = req.query.work_mode || req.query.workMode || '';
        const employmentTypeFilter = req.query.employment_type || req.query.employmentType || '';
        const genderFilter = req.query.gender || '';

        // Build where clause using AND conditions
        const andConditions = [];

        // User access constraint based on permissions
        if (!hasAllUsersAccess) {
            if (hasSubordinatesAccess) {
                // User can only see their assigned employees (subordinates)
                andConditions.push({ approving_manager_id: req.userId });
            } else {
                // No access - return empty (should not happen if middleware works correctly)
                return res.json({ users: [], total: 0, page: 1, totalPages: 0 });
            }
        }

        // Search constraint
        if (search) {
            andConditions.push({
                [Op.or]: [
                    { firstname: { [Op.like]: `%${search}%` } },
                    { lastname: { [Op.like]: `%${search}%` } },
                    { email: { [Op.like]: `%${search}%` } }
                ]
            });
        }

        // Letter constraint (filter by first letter of firstname)
        if (letter) {
            andConditions.push({
                firstname: { [Op.like]: `${letter}%` }
            });
        }

        // Role constraint
        if (role) {
            const roleIds = role.split(',').map(r => parseInt(r.trim())).filter(r => !isNaN(r));
            if (roleIds.length > 0) {
                andConditions.push({
                    role: { [Op.in]: roleIds }
                });
            }
        }

        // User Type constraint (WorkPulse-only vs External system users)
        if (userType === 'workpulse') {
            // WorkPulse-only users (userid is NULL)
            andConditions.push({
                userid: null
            });
        } else if (userType === 'external') {
            // External system users (userid is NOT NULL)
            andConditions.push({
                userid: { [Op.not]: null }
            });
        }

        // Manager constraint
        if (manager) {
            const managerIds = manager.split(',').map(m => parseInt(m.trim())).filter(m => !isNaN(m));
            if (managerIds.length > 0) {
                andConditions.push({
                    approving_manager_id: { [Op.in]: managerIds }
                });
            }
        }

        // Work Mode constraint
        if (workMode) {
            const modes = workMode.split(',').map(m => m.trim()).filter(Boolean);
            if (modes.length > 0) {
                const modeConditions = [];
                modes.forEach(m => {
                    if (m.toLowerCase() === 'office') {
                        modeConditions.push({ work_mode: 'Office' });
                        modeConditions.push({ work_mode: 'Regular' });
                        modeConditions.push({ work_mode: null });
                    } else if (m.toLowerCase() === 'work from home' || m.toLowerCase() === 'wfh') {
                        modeConditions.push({ work_mode: 'Work from home' });
                    } else if (m.toLowerCase() === 'hybrid') {
                        modeConditions.push({ work_mode: 'Hybrid' });
                    } else {
                        modeConditions.push({ work_mode: m });
                    }
                });
                andConditions.push({
                    [Op.or]: modeConditions
                });
            }
        }

        // Employment Type constraint
        if (employmentTypeFilter) {
            const types = employmentTypeFilter.split(',').map(t => normalizeEmploymentType(t.trim())).filter(Boolean);
            if (types.length > 0) {
                andConditions.push({ employment_type: { [Op.in]: types } });
            }
        }

        // Gender constraint
        if (genderFilter) {
            const genders = genderFilter.split(',').map(g => g.trim()).filter(Boolean);
            const hasUnspecified = genders.some(g => ['unspecified', 'not specified', 'null'].includes(g.toLowerCase()));
            const specifiedGenders = genders.filter(g => !['unspecified', 'not specified', 'null'].includes(g.toLowerCase()));

            const genderConditions = [];
            if (specifiedGenders.length > 0) {
                genderConditions.push({ gender: { [Op.in]: specifiedGenders } });
            }
            if (hasUnspecified) {
                genderConditions.push({ gender: null });
                genderConditions.push({ gender: '' });
            }
            if (genderConditions.length > 0) {
                andConditions.push({ [Op.or]: genderConditions });
            }
        }

        // Status constraint
        if (status) {
            const statuses = status.split(',').map(s => s.trim());
            const accountConditions = [];
            const profileConditions = [];

            statuses.forEach(s => {
                if (s === 'active') {
                    accountConditions.push({ active: 1 });
                } else if (s === 'inactive') {
                    accountConditions.push({ active: 0 });
                } else if (s === 'incomplete') {
                    profileConditions.push({
                        [Op.or]: [
                            { role: 0 },
                            { role: null },
                            { gender: null },
                            { gender: '' }
                        ]
                    });
                } else if (s === 'unapproved') {
                    // Match frontend Pending HR Approval logic:
                    // Not Pending_Candidate, AND either no leaves assigned OR (Pending_HR_Approval with missing required details)
                    const leaveTypesTable = db.user_leave_types.getTableName();
                    profileConditions.push({
                        [Op.and]: [
                            {
                                [Op.or]: [
                                    { '$profile_info.onboarding_status$': null },
                                    { '$profile_info.onboarding_status$': { [Op.ne]: 'Pending_Candidate' } }
                                ]
                            },
                            {
                                [Op.or]: [
                                    db.sequelize.literal(`NOT EXISTS (SELECT 1 FROM \`${leaveTypesTable}\` ult WHERE ult.user_id = \`${TblStaff.name}\`.\`staffid\`)`),
                                    {
                                        [Op.and]: [
                                            { '$profile_info.onboarding_status$': 'Pending_HR_Approval' },
                                            {
                                                [Op.or]: [
                                                    { email: null },
                                                    { email: '' },
                                                    { role: null },
                                                    { role: 0 },
                                                    { approving_manager_id: null },
                                                    { '$profile_info.date_of_joining$': null },
                                                    { work_mode: null },
                                                    { work_mode: '' },
                                                    { employment_type: null },
                                                    { employment_type: '' }
                                                ]
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    });
                } else if (s === 'update_required') {
                    // Users missing any of: gender, reporting manager, email, date of birth, or declaration
                    profileConditions.push({
                        [Op.or]: [
                            { gender: null },
                            { gender: '' },
                            { approving_manager_id: null },
                            { email: null },
                            { email: '' },
                            { '$profile_info.date_of_birth$': null },
                            {
                                [Op.and]: [
                                    {
                                        [Op.or]: [
                                            { '$profile_info.consent_given$': null },
                                            { '$profile_info.consent_given$': false },
                                            { '$profile_info.consent_given$': 0 }
                                        ]
                                    },
                                    {
                                        [Op.or]: [
                                            { '$profile_info.signature_path$': null },
                                            { '$profile_info.signature_path$': '' }
                                        ]
                                    }
                                ]
                            },
                            { '$profile_info.onboarding_status$': 'Pending_Candidate' },
                            // Users with no employee_profiles row (date_of_birth/declaration definitely missing)
                            { '$profile_info.id$': null }
                        ]
                    });
                }
            });

            if (accountConditions.length > 0 && profileConditions.length > 0) {
                andConditions.push({
                    [Op.and]: [
                        { [Op.or]: accountConditions },
                        { [Op.or]: profileConditions }
                    ]
                });
            } else if (accountConditions.length > 0) {
                andConditions.push({
                    [Op.or]: accountConditions
                });
            } else if (profileConditions.length > 0) {
                andConditions.push({
                    [Op.and]: [
                        { active: 1 },
                        { [Op.or]: profileConditions }
                    ]
                });
            }
        }

        const whereClause = andConditions.length > 0 ? { [Op.and]: andConditions } : {};

        const queryOptions = {
            where: whereClause,
            attributes: ['staffid', 'userid', 'firstname', 'lastname', 'email', 'secondary_email', 'role', 'active', 'approving_manager_id', 'admin', 'gender', 'last_login', 'face_image_path', 'face_registered_at', 'work_mode', 'hybrid_office_days', 'employment_type'],
            include: [
                { model: EmployeeProfile, as: 'profile_info', required: false, attributes: ['id', 'image_path', 'onboarding_status', 'consent_given', 'signature_path', 'date_of_birth', 'date_of_joining'] },
                { model: db.employee_documents, as: 'documents', required: false, where: { document_type: 'photo' }, attributes: ['id', 'file_path', 'document_type'] }
            ],
            distinct: true,
            subQuery: false,
            order: [['firstname', 'ASC'], ['lastname', 'ASC']]
        };

        if (limit) {
            queryOptions.limit = limit;
            queryOptions.offset = offset;
        }

        const { count, rows } = await TblStaff.findAndCountAll(queryOptions);

        // Fetch assigned leave type counts in one query for approval status checks
        const staffIds = rows.map(u => u.staffid);
        const leaveCountMap = {};
        if (staffIds.length > 0) {
            const leaveCounts = await db.user_leave_types.findAll({
                attributes: ['user_id', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']],
                where: { user_id: { [Op.in]: staffIds } },
                group: ['user_id'],
                raw: true
            });
            leaveCounts.forEach(lc => {
                leaveCountMap[lc.user_id] = parseInt(lc.count, 10) || 0;
            });
        }

        // Fallback to Passport Size Photograph document if profile_info.image_path is not uploaded
        rows.forEach(user => {
            user.setDataValue('assigned_leave_count', leaveCountMap[user.staffid] || 0);
            if ((!user.profile_info || !user.profile_info.image_path) && user.documents && user.documents.length > 0) {
                const photoPath = user.documents[0].file_path;
                if (!user.profile_info) {
                    user.setDataValue('profile_info', { image_path: photoPath });
                } else {
                    user.profile_info.image_path = photoPath;
                }
            }
        });

        res.send({
            totalItems: count,
            users: rows,
            totalPages: limit ? Math.ceil(count / limit) : 1,
            currentPage: page
        });
    } catch (err) {
        res.status(500).send({
            message: err.message || "Some error occurred while retrieving users."
        });
    }
};

// Get active staff members whose birthday falls today (HR and above only)
exports.getTodaysBirthdays = async (req, res) => {
    try {
        const tz = await getAppTimezone();
        const birthdays = await birthdayUtil.getTodaysBirthdays(tz);

        res.status(200).send({
            date: birthdayUtil.getTodayDateString(tz),
            count: birthdays.length,
            birthdays
        });
    } catch (err) {
        console.error("Error in getTodaysBirthdays:", err);
        res.status(500).send({
            message: err.message || "Some error occurred while retrieving today's birthdays."
        });
    }
};

/**
 * Manually send birthday wishes from the dashboard.
 * Body: { staff_ids?: number[] } — omit to wish everyone still pending today.
 * Each wish goes to the staff member's official and personal address, and is
 * recorded so neither this endpoint nor the scheduled job double-sends.
 */
exports.sendBirthdayWishes = async (req, res) => {
    try {
        const tz = await getAppTimezone();
        const dateStr = birthdayUtil.getTodayDateString(tz);
        const dateLabel = birthdayUtil.getTodayLongLabel(tz);

        const birthdays = await birthdayUtil.getTodaysBirthdays(tz);
        if (birthdays.length === 0) {
            return res.status(200).send({ message: "No staff birthdays today.", results: [] });
        }

        const { staff_ids } = req.body || {};
        let targets = birthdays;

        if (Array.isArray(staff_ids) && staff_ids.length > 0) {
            const requested = staff_ids.map(Number);
            targets = birthdays.filter(b => requested.includes(b.staff_id));

            if (targets.length === 0) {
                return res.status(404).send({ message: "None of the given staff have a birthday today." });
            }
        }

        const results = [];
        for (const person of targets) {
            results.push(await birthdayUtil.sendBirthdayWish(person, {
                dateStr,
                dateLabel,
                source: 'manual',
                triggeredBy: req.userId
            }));
        }

        const sent = results.filter(r => r.outcome === 'sent');
        const inactive = results.filter(r => r.outcome === 'inactive');
        const skipped = results.filter(r => r.outcome === 'already_sent');
        const noEmail = results.filter(r => r.outcome === 'no_email');
        const failed = results.filter(r => r.outcome === 'failed');

        for (const r of sent) {
            await logActivity({
                admin_id: req.userId,
                action: 'CREATE',
                entity: 'BirthdayWish',
                entity_id: r.staff_id,
                description: `Sent birthday wish to ${r.name} (${r.recipients.join(', ')})`,
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });
        }

        res.status(failed.length > 0 && sent.length === 0 ? 502 : 200).send({
            message: `${sent.length} birthday wish(es) sent.${inactive.length > 0 ? ` ${inactive.length} skipped because employee is inactive.` : ''}`,
            sent: sent.length,
            inactive: inactive.length,
            skipped: skipped.length,
            no_email: noEmail.length,
            failed: failed.length,
            results
        });
    } catch (err) {
        console.error("Error in sendBirthdayWishes:", err);
        res.status(500).send({
            message: err.message || "Some error occurred while sending birthday wishes."
        });
    }
};

// Get active staff members whose work anniversary falls today (HR and above only)
exports.getTodaysAnniversaries = async (req, res) => {
    try {
        const tz = await getAppTimezone();
        const anniversaries = await anniversaryUtil.getTodaysAnniversaries(tz);

        res.status(200).send({
            date: anniversaryUtil.getTodayDateString(tz),
            count: anniversaries.length,
            anniversaries
        });
    } catch (err) {
        console.error("Error in getTodaysAnniversaries:", err);
        res.status(500).send({
            message: err.message || "Some error occurred while retrieving today's work anniversaries."
        });
    }
};

/**
 * Manually send work anniversary wishes from the dashboard.
 * Body: { staff_ids?: number[] } — omit to wish everyone still pending today.
 */
exports.sendAnniversaryWishes = async (req, res) => {
    try {
        const tz = await getAppTimezone();
        const dateStr = anniversaryUtil.getTodayDateString(tz);
        const dateLabel = anniversaryUtil.getTodayLongLabel(tz);

        const anniversaries = await anniversaryUtil.getTodaysAnniversaries(tz);
        if (anniversaries.length === 0) {
            return res.status(200).send({ message: "No staff work anniversaries today.", results: [] });
        }

        const { staff_ids } = req.body || {};
        let targets = anniversaries;

        if (Array.isArray(staff_ids) && staff_ids.length > 0) {
            const requested = staff_ids.map(Number);
            targets = anniversaries.filter(a => requested.includes(a.staff_id));

            if (targets.length === 0) {
                return res.status(404).send({ message: "None of the given staff have a work anniversary today." });
            }
        }

        const results = [];
        for (const person of targets) {
            results.push(await anniversaryUtil.sendAnniversaryWish(person, {
                dateStr,
                dateLabel,
                source: 'manual',
                triggeredBy: req.userId
            }));
        }

        const sent = results.filter(r => r.outcome === 'sent');
        const inactive = results.filter(r => r.outcome === 'inactive');
        const skipped = results.filter(r => r.outcome === 'already_sent');
        const noEmail = results.filter(r => r.outcome === 'no_email');
        const failed = results.filter(r => r.outcome === 'failed');

        for (const r of sent) {
            await logActivity({
                admin_id: req.userId,
                action: 'CREATE',
                entity: 'AnniversaryWish',
                entity_id: r.staff_id,
                description: `Sent work anniversary wish to ${r.name} (${r.recipients.join(', ')})`,
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });
        }

        res.status(failed.length > 0 && sent.length === 0 ? 502 : 200).send({
            message: `${sent.length} work anniversary wish(es) sent.${inactive.length > 0 ? ` ${inactive.length} skipped because employee is inactive.` : ''}`,
            sent: sent.length,
            inactive: inactive.length,
            skipped: skipped.length,
            no_email: noEmail.length,
            failed: failed.length,
            results
        });
    } catch (err) {
        console.error("Error in sendAnniversaryWishes:", err);
        res.status(500).send({
            message: err.message || "Some error occurred while sending work anniversary wishes."
        });
    }
};

exports.getManagersAndAdmins = async (req, res) => {
    const { Op } = require("sequelize");
    const Role = db.roles;

    try {
        // Get all roles that have any approval permission (can_approve_leave or can_approve_onduty not 'none')
        const approverRoles = await Role.findAll({
            where: {
                [Op.or]: [
                    { can_approve_leave: { [Op.ne]: 'none' } },
                    { can_approve_onduty: { [Op.ne]: 'none' } }
                ]
            },
            attributes: ['id']
        });

        const approverRoleIds = approverRoles.map(r => r.id);

        let users = await TblStaff.findAll({
            where: {
                role: { [Op.in]: approverRoleIds },
                active: 1
            },
            attributes: ['staffid', 'userid', 'firstname', 'lastname', 'email', 'role', 'approving_manager_id'],
            include: [
                {
                    model: db.roles,
                    as: 'role_info',
                    attributes: ['display_name', 'name']
                }
            ],
            order: [['firstname', 'ASC'], ['lastname', 'ASC']]
        });

        const reporteesCount = await TblStaff.findAll({
            attributes: ['approving_manager_id', [db.sequelize.fn('COUNT', db.sequelize.col('staffid')), 'count']],
            where: {
                approving_manager_id: { [Op.not]: null }
            },
            group: ['approving_manager_id'],
            raw: true
        });

        const reporteesMap = {};
        reporteesCount.forEach(r => {
            reporteesMap[r.approving_manager_id] = parseInt(r.count);
        });

        users = users.map(u => {
            const userJson = u.toJSON ? u.toJSON() : u;
            return {
                ...userJson,
                role_name: userJson.role_info ? (userJson.role_info.display_name || userJson.role_info.name) : 'Manager/Admin',
                has_reportees: !!reporteesMap[userJson.staffid || userJson.id]
            };
        });

        res.send(users);
    } catch (err) {
        res.status(500).send({
            message: err.message || "Some error occurred while retrieving managers and admins."
        });
    }
};

exports.getPendingApprovals = async (req, res) => {
    const { Op } = require("sequelize");

    // Get current user from token
    const currentUserId = req.userId; // Set by authJwt middleware

    console.log('\n=== getPendingApprovals called ===');
    console.log('Current User ID:', currentUserId);

    try {
        // Get the current user to check their role
        const currentUser = await TblStaff.findByPk(currentUserId);
        if (!currentUser) {
            console.log('User not found:', currentUserId);
            return res.status(404).send({
                message: "User not found."
            });
        }

        console.log('Current User:', currentUser.firstname, 'Role:', currentUser.role);

        // Check if user can approve all (based on role permissions)
        const Role = db.roles;
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;
        const canApproveAllLeave = userRole && userRole.can_approve_leave === 'all';
        const canApproveAllOnDuty = userRole && userRole.can_approve_onduty === 'all';

        // Get reportees if user doesn't have 'all' permission for either type
        let reporteeIds = [];
        if (!canApproveAllLeave || !canApproveAllOnDuty) {
            const reportees = await TblStaff.findAll({
                attributes: ['staffid'],
                where: { approving_manager_id: currentUserId },
                raw: true
            });
            reporteeIds = reportees.map(r => r.staffid);
            console.log('Filtering by manager_id:', currentUserId, 'reportees:', reporteeIds);
        }

        // Fetch all approvals (we'll filter by type after enrichment)
        const approvals = await Approval.findAll({
            order: [['id', 'DESC']],
            raw: true
        });

        console.log('Found approvals:', approvals.length);
        approvals.forEach(a => {
            console.log('  - Approval', a.id, '| Type:', a.attendance_log_id ? 'attendance' : (a.on_duty_log_id ? 'on-duty' : 'UNKNOWN'), '| Manager:', a.manager_id, '| Status:', a.status);
        });

        // For each approval, fetch the related data
        const enrichedApprovals = await Promise.all(
            approvals.map(async (approval) => {
                const enriched = { ...approval };

                // Attendance logs model doesn't exist in current schema
                enriched.attendance_log = null;

                // Fetch on-duty log if exists
                if (approval.on_duty_log_id) {
                    console.log('Fetching on_duty_log:', approval.on_duty_log_id);
                    const onDutyLogRaw = await db.on_duty_logs.findByPk(
                        approval.on_duty_log_id,
                        {
                            include: [
                                {
                                    model: TblStaff,
                                    as: 'user',
                                    attributes: ['firstname', 'lastname', 'email', 'staffid', 'approving_manager_id']
                                }
                            ]
                        }
                    );

                    if (onDutyLogRaw) {
                        enriched.on_duty_log = onDutyLogRaw.toJSON();
                        enriched.on_duty_log.tblstaff = enriched.on_duty_log.user;
                    } else {
                        enriched.on_duty_log = null;
                    }

                    if (!onDutyLogRaw) {
                        console.log('⚠️  on_duty_log not found for ID:', approval.on_duty_log_id);
                    } else {
                        console.log('✅ on_duty_log found:', onDutyLogRaw.client_name);
                    }
                } else {
                    enriched.on_duty_log = null;
                }

                // Fetch manager
                const manager = await TblStaff.findByPk(
                    approval.manager_id,
                    { attributes: ['firstname', 'lastname', 'staffid'] }
                );
                enriched.manager = manager;

                return enriched;
            })
        );

        console.log('Enriched approvals:', enrichedApprovals.length);

        // Filter approvals based on type and permission
        const filteredApprovals = enrichedApprovals.filter(approval => {
            // For leave requests (attendance_log_id exists)
            if (approval.attendance_log_id) {
                // Check if user has permission to approve leave
                if (canApproveAllLeave) {
                    return true; // Can see all leave requests
                } else if (userRole && userRole.can_approve_leave === 'subordinates') {
                    // Can only see leave requests from reportees
                    return approval.manager_id === currentUserId;
                }
                return false; // No leave approval permission
            }

            // For on-duty requests (on_duty_log_id exists)
            if (approval.on_duty_log_id) {
                // Check if user has permission to approve on-duty
                if (canApproveAllOnDuty) {
                    return true; // Can see all on-duty requests
                } else if (userRole && userRole.can_approve_onduty === 'subordinates') {
                    // Can only see on-duty requests from reportees
                    return approval.manager_id === currentUserId;
                }
                return false; // No on-duty approval permission
            }

            return false; // Unknown approval type
        });

        console.log('Filtered approvals:', filteredApprovals.length);
        console.log('=== getPendingApprovals complete ===\n');
        res.send(filteredApprovals);
    } catch (err) {
        console.error('❌ Error in getPendingApprovals:', err.message);
        console.error(err.stack);
        res.status(500).send({
            message: err.message || "Some error occurred while retrieving approvals."
        });
    }
};

exports.approveAttendance = async (req, res) => {
    const id = req.params.id;

    // Whitelist only the two allowed fields — prevents mass assignment
    const { status, rejection_reason } = req.body;

    // Validate status is a known enum value
    const allowedStatuses = ['Approved', 'Rejected'];
    if (!status || !allowedStatuses.includes(status)) {
        return res.status(400).send({ message: "Invalid status value. Must be 'Approved' or 'Rejected'." });
    }

    // rejection_reason is mandatory when rejecting
    if (status === 'Rejected' && !rejection_reason) {
        return res.status(400).send({ message: "rejection_reason is required when rejecting." });
    }

    try {
        // Fetch the approval record to verify it exists and check scope
        const approval = await Approval.findByPk(id);
        if (!approval) {
            return res.status(404).send({ message: `Approval with id=${id} not found.` });
        }

        // Scope check: caller must be the designated manager on this approval,
        // OR have a role with global approval permission (can_approve_* === 'all')
        const Role = db.roles;
        const currentUser = await TblStaff.findByPk(req.userId);
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        const hasGlobalApproval = userRole && (
            userRole.can_approve_leave === 'all' ||
            userRole.can_approve_onduty === 'all' ||
            userRole.can_approve_timeoff === 'all'
        );
        const isDesignatedManager = approval.manager_id === req.userId;

        if (!isDesignatedManager && !hasGlobalApproval) {
            return res.status(403).send({ message: "You are not authorised to act on this approval." });
        }

        // Update only the whitelisted fields
        const [num] = await Approval.update(
            { status, rejection_reason: rejection_reason || null },
            { where: { id } }
        );

        if (num === 1) {
            await logActivity({
                admin_id: req.userId,
                action: status === 'Approved' ? 'APPROVE' : 'REJECT',
                entity: 'Approval',
                entity_id: id,
                affected_user_id: approval.staff_id || null,
                description: `${status} attendance request (Approval ID: ${id})${rejection_reason ? ': ' + rejection_reason : ''}`,
                old_values: { status: approval.status },
                new_values: { status, rejection_reason: rejection_reason || null },
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });
            res.send({ message: "Approval status was updated successfully." });
        } else {
            res.status(400).send({ message: `Cannot update Approval with id=${id}.` });
        }
    } catch (err) {
        res.status(500).send({ message: "Error updating Approval with id=" + id });
    }
};

exports.getAttendanceReports = async (req, res) => {
    console.log('API Hit: getAttendanceReports', req.query);
    try {
        const { Op } = require("sequelize");
        const LeaveRequest = db.leave_requests;
        const OnDutyLog = db.on_duty_logs;
        const TimeOffRequest = db.time_off_requests;
        const Staff = db.user;
        const Role = db.roles;
        const reportTz = await getAppTimezone();

        // --- 1. Permissions & User Scoping ---
        const currentUser = await Staff.findByPk(req.userId);
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        // Determine what the user can see
        const canViewAllReports = userRole && userRole.can_view_reports === 'all';
        const canViewSubordinateReports = userRole && (userRole.can_view_reports === 'subordinates' || userRole.can_view_reports === 'all');

        let reporteeIds = [];
        // If strict subordinate viewer, fetch reportees
        if (!canViewAllReports && canViewSubordinateReports) {
            const reportees = await Staff.findAll({
                attributes: ['staffid'],
                where: { approving_manager_id: req.userId },
                raw: true
            });
            reporteeIds = reportees.map(r => r.staffid);

            // If explicit user filter is applied, ensure it's a reportee
            if (req.query.userId && !reporteeIds.includes(parseInt(req.query.userId))) {
                // Trying to access non-reportee
                return res.send({
                    totalItems: 0,
                    totalPages: 0,
                    currentPage: 1,
                    reports: []
                });
            }
        } else if (!canViewAllReports && !canViewSubordinateReports) {
            // Can't view any reports? Or maybe just own? 
            // Assuming "not all" and "not subordinates" means "none" or "own" logic if we had it.
            // For safety, return empty if no read permission
            if (!userRole.can_view_reports) return res.send({ totalItems: 0, reports: [] });
        }

        // --- 2. Filters (Query Params) ---
        // type: 'leave', 'onduty', 'both' (default)
        // userId: int
        // dateFilter: 'all', '7days', '30days', '90days' (handled via dates) or legacy startDate/endDate
        // status: 'approved', 'pending', 'rejected', 'active', 'completed', 'all'

        const { page = 1, limit = 10, type = 'both', userId, dateFilter, status } = req.query;
        const limitVal = parseInt(limit);
        const offsetVal = (parseInt(page) - 1) * limitVal;

        // Build Date Query
        let dateWhereLeave = {};
        let dateWhereOnDuty = {};
        let dateWhereTimeOff = {};

        // Support startDate/endDate (custom range) or dateFilter presets
        const { startDate, endDate } = req.query;

        if (startDate && endDate) {
            const [sUTC] = getUTCBounds(startDate, reportTz);
            const [, eUTC] = getUTCBounds(endDate, reportTz);

            // Leave requests use DATEONLY, so we can use strings if we want, but between works too
            dateWhereLeave[Op.and] = [
                { start_date: { [Op.lte]: endDate } },
                { end_date: { [Op.gte]: startDate } }
            ];
            dateWhereOnDuty.start_time = { [Op.between]: [sUTC, eUTC] };
            dateWhereTimeOff.date = { [Op.between]: [startDate, endDate] };
        } else if (dateFilter && dateFilter !== 'all') {
            const now = new Date();
            const nowIST = formatDateInTimezone(now, reportTz);
            const todayStr = nowIST.split(' ')[0];

            let fromUTC = null;
            let toUTC = null;
            let fromStr = null;
            let toStr = null;

            if (dateFilter === 'today') {
                const [s, e] = getUTCBounds(todayStr, reportTz);
                fromUTC = s; toUTC = e;
                fromStr = todayStr; toStr = todayStr;
            } else if (dateFilter === '7days') {
                const d = new Date();
                d.setDate(d.getDate() - 7);
                const dIST = formatDateInTimezone(d, reportTz).split(' ')[0];
                const [s] = getUTCBounds(dIST, reportTz);
                const [, e] = getUTCBounds(todayStr, reportTz);
                fromUTC = s; toUTC = e;
                fromStr = dIST; toStr = todayStr;
            } else if (dateFilter === '30days') {
                const d = new Date();
                d.setDate(d.getDate() - 30);
                const dIST = formatDateInTimezone(d, reportTz).split(' ')[0];
                const [s] = getUTCBounds(dIST, reportTz);
                const [, e] = getUTCBounds(todayStr, reportTz);
                fromUTC = s; toUTC = e;
                fromStr = dIST; toStr = todayStr;
            } else if (dateFilter === 'thismonth') {
                const [y, m] = todayStr.split('-').map(Number);
                const startStr = `${y}-${String(m).padStart(2, '0')}-01`;
                const endStr = `${y}-${String(m).padStart(2, '0')}-${new Date(y, m, 0).getDate()}`;
                const [s] = getUTCBounds(startStr, reportTz);
                const [, e] = getUTCBounds(endStr, reportTz);
                fromUTC = s; toUTC = e;
                fromStr = startStr; toStr = endStr;
            }
            // ... (adding other presets if needed, but these are the most common)

            if (fromUTC && toUTC) {
                dateWhereOnDuty.start_time = { [Op.between]: [fromUTC, toUTC] };
            }
            if (fromStr && toStr) {
                dateWhereLeave[Op.and] = [
                    { start_date: { [Op.lte]: toStr } },
                    { end_date: { [Op.gte]: fromStr } }
                ];
                dateWhereTimeOff.date = { [Op.between]: [fromStr, toStr] };
            }
        }

        // User Query
        let userWhere = {};
        if (userId) {
            userWhere.staff_id = parseInt(userId);
        } else if (!canViewAllReports) {
            userWhere.staff_id = { [Op.in]: reporteeIds };
        }

        // Status Query (Complex mapping due to different statuses)
        let statusWhereLeave = {};
        let statusWhereOnDuty = {};
        let statusWhereTimeOff = {};

        if (status && status !== 'all') {
            if (status === 'approved') {
                statusWhereLeave.status = 'Approved';
                statusWhereOnDuty.status = 'Approved';
                statusWhereTimeOff.status = 'Approved';
            } else if (status === 'pending') {
                // Pending = items pending approval that are completed/ready for review
                statusWhereLeave.status = 'Pending';
                // For on-duty, pending means completed session awaiting approval
                statusWhereOnDuty.status = 'Pending';
                statusWhereOnDuty.end_time = { [Op.ne]: null };
                statusWhereTimeOff.status = 'Pending';
            } else if (status === 'rejected') {
                statusWhereLeave.status = 'Rejected';
                statusWhereOnDuty.status = 'Rejected';
                statusWhereTimeOff.status = 'Rejected';
            } else if (status === 'active') {
                // Active = on-duty with no end_time (still in progress)
                statusWhereOnDuty.end_time = null;
                // Leaves and time-off don't have "active" state - exclude them for this filter
                statusWhereLeave.id = null;
                statusWhereTimeOff.id = null;
            } else if (status === 'completed') {
                // Completed = on-duty with end_time (session finished, any approval status)
                statusWhereOnDuty.end_time = { [Op.ne]: null };
                // For leaves, "completed" means approved
                statusWhereLeave.status = 'Approved';
                statusWhereTimeOff.status = 'Approved';
            }
        }

        // --- 3. "Lightweight Index" Fetch ---
        // Fetch ID, Date from both tables matching filters

        let allItems = [];

        // Fetch Leaves
        if (type === 'both' || type === 'all' || type === 'leave') {
            const leaves = await LeaveRequest.findAll({
                attributes: ['id', 'start_date', 'createdAt'],
                where: { ...userWhere, ...dateWhereLeave, ...statusWhereLeave },
                raw: true
            });
            allItems = allItems.concat(leaves.map(l => ({
                id: l.id,
                date: new Date(l.start_date || l.createdAt),
                type: 'leave'
            })));
        }

        // Fetch OnDuty
        if (type === 'both' || type === 'all' || type === 'onduty') {
            const onDuties = await OnDutyLog.findAll({
                attributes: ['id', 'start_time', 'createdAt'],
                where: { ...userWhere, ...dateWhereOnDuty, ...statusWhereOnDuty },
                raw: true
            });
            allItems = allItems.concat(onDuties.map(o => ({
                id: o.id,
                date: new Date(o.start_time || o.createdAt),
                type: 'onduty'
            })));
        }

        // Fetch Time-Off
        if (type === 'both' || type === 'all' || type === 'timeoff') {
            const timeOffs = await TimeOffRequest.findAll({
                attributes: ['id', 'date', 'createdAt'],
                where: { ...userWhere, ...dateWhereTimeOff, ...statusWhereTimeOff },
                raw: true
            });
            allItems = allItems.concat(timeOffs.map(t => ({
                id: t.id,
                date: new Date(t.date || t.createdAt),
                type: 'timeoff'
            })));
        }

        // --- 4. Sort & Slice ---
        // Sort descending by date
        allItems.sort((a, b) => b.date - a.date);

        const totalItems = allItems.length;
        const totalPages = Math.ceil(totalItems / limitVal);

        // Slice for current page
        const pagedItems = allItems.slice(offsetVal, offsetVal + limitVal);

        // --- 5. Validating Slice ---
        if (pagedItems.length === 0) {
            return res.send({
                totalItems,
                totalPages,
                currentPage: parseInt(page),
                reports: []
            });
        }

        // --- 6. Fetch Full Details for Sliced Items ---
        const leaveIds = pagedItems.filter(i => i.type === 'leave').map(i => i.id);
        const onDutyIds = pagedItems.filter(i => i.type === 'onduty').map(i => i.id);
        const timeOffIds = pagedItems.filter(i => i.type === 'timeoff').map(i => i.id);

        let finalReports = [];

        if (leaveIds.length > 0) {
            const fullLeaves = await LeaveRequest.findAll({
                where: { id: { [Op.in]: leaveIds } },
                include: [
                    { model: db.user, as: 'user', attributes: ['staffid', 'firstname', 'lastname', 'email'] },
                    { model: db.user, as: 'approver', attributes: ['staffid', 'firstname', 'lastname', 'email'], required: false }
                ]
            });

            finalReports = finalReports.concat(fullLeaves.map(leave => ({
                id: leave.id,
                staff_id: leave.staff_id,
                type: 'leave', // Helper for frontend
                date: leave.start_date,
                start_date: leave.start_date,
                end_date: leave.end_date,
                is_half_day: leave.is_half_day || false,
                leave_type: leave.leave_type,
                reason: leave.reason,
                status: leave.status,
                rejection_reason: leave.rejection_reason,
                createdAt: leave.createdAt,
                updatedAt: leave.updatedAt,
                on_duty: false,
                tblstaff: leave.user,
                approver: leave.approver || null
            })));
        }

        if (onDutyIds.length > 0) {
            const fullOnDuties = await OnDutyLog.findAll({
                where: { id: { [Op.in]: onDutyIds } },
                include: [
                    { model: db.user, as: 'user', attributes: ['staffid', 'firstname', 'lastname', 'email'] },
                    { model: db.user, as: 'approver', attributes: ['staffid', 'firstname', 'lastname', 'email'], required: false }
                ]
            });

            finalReports = finalReports.concat(fullOnDuties.map(log => ({
                id: log.id,
                staff_id: log.staff_id,
                type: 'onduty',
                check_in_time: formatDateInTimezone(log.start_time, reportTz),
                check_out_time: formatDateInTimezone(log.end_time, reportTz),
                date: getDateInTimezone(log.start_time, reportTz),
                location: log.location,
                end_location: log.end_location,
                client_name: log.client_name,
                purpose: log.purpose,
                status: log.status,
                rejection_reason: log.rejection_reason,
                createdAt: log.createdAt,
                updatedAt: log.updatedAt,
                on_duty: true,
                tblstaff: log.user,
                approver: log.approver || null
            })));
        }

        if (timeOffIds.length > 0) {
            const fullTimeOffs = await TimeOffRequest.findAll({
                where: { id: { [Op.in]: timeOffIds } },
                include: [
                    { model: db.user, as: 'user', attributes: ['staffid', 'firstname', 'lastname', 'email'] },
                    { model: db.user, as: 'approver', attributes: ['staffid', 'firstname', 'lastname', 'email'], required: false }
                ]
            });

            finalReports = finalReports.concat(fullTimeOffs.map(timeOff => ({
                id: timeOff.id,
                staff_id: timeOff.staff_id,
                type: 'timeoff',
                date: timeOff.date,
                start_time: timeOff.start_time,
                end_time: timeOff.end_time,
                reason: timeOff.reason,
                status: timeOff.status,
                rejection_reason: timeOff.rejection_reason,
                createdAt: timeOff.createdAt,
                updatedAt: timeOff.updatedAt,
                on_duty: false,
                tblstaff: timeOff.user,
                approver: timeOff.approver || null
            })));
        }

        // --- 7. Final Sort (to match the sliced order) ---
        finalReports.sort((a, b) => {
            const dateA = new Date(a.date || a.check_in_time || a.start_date);
            const dateB = new Date(b.date || b.check_in_time || a.start_date);
            return dateB - dateA;
        });

        res.send({
            totalItems,
            totalPages,
            currentPage: parseInt(page),
            reports: finalReports
        });

    } catch (err) {
        console.error('Error in getAttendanceReports:', err);
        res.status(500).send({
            message: err.message || "Some error occurred while retrieving reports."
        });
    }
};

exports.getMonthlySummary = async (req, res) => {
    console.log('API Hit: getMonthlySummary', req.query);
    try {
        const { Op } = require("sequelize");
        const AttendanceLog = db.attendance_logs;
        const LeaveRequest = db.leave_requests;
        const OnDutyLog = db.on_duty_logs;
        const TimeOffRequest = db.time_off_requests;
        const Staff = db.user;
        const Role = db.roles;
        const reportTz = await getAppTimezone();

        const { month, year } = req.query;
        if (!month || !year) {
            return res.status(400).send({ message: "month and year are required query parameters." });
        }

        const m = parseInt(month);
        const y = parseInt(year);
        const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
        const lastDay = new Date(y, m, 0).getDate();
        const endDate = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

        // UTC bounds for timestamp columns
        const [sUTC] = getUTCBounds(startDate, reportTz);
        const [, eUTC] = getUTCBounds(endDate, reportTz);

        // --- Permissions ---
        const currentUser = await Staff.findByPk(req.userId);
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;
        const canViewAll = userRole && userRole.can_view_reports === 'all';
        const canViewSubs = userRole && (userRole.can_view_reports === 'subordinates' || userRole.can_view_reports === 'all');

        let staffFilter = {};
        if (!canViewAll && canViewSubs) {
            const reportees = await Staff.findAll({
                attributes: ['staffid'],
                where: { approving_manager_id: req.userId },
                raw: true
            });
            const reporteeIds = reportees.map(r => r.staffid);
            staffFilter = { staff_id: { [Op.in]: reporteeIds } };
        } else if (!canViewAll && !canViewSubs) {
            return res.send({ summary: [] });
        }

        const attendanceEnabled = await isAttendanceModuleEnabled();

        // --- Fetch Attendance Logs in date range ---
        const attendanceLogs = attendanceEnabled ? await AttendanceLog.findAll({
            where: {
                ...staffFilter,
                [Op.or]: [
                    { date: { [Op.between]: [startDate, endDate] } },
                    { check_in_time: { [Op.between]: [sUTC, eUTC] } }
                ]
            },
            include: [{ model: Staff, as: 'user', attributes: ['staffid', 'firstname', 'lastname', 'email', 'employment_type'] }],
            order: [['date', 'ASC'], ['check_in_time', 'ASC']]
        }) : [];

        // --- Fetch Leave Requests in date range ---
        const leaves = await LeaveRequest.findAll({
            where: {
                ...staffFilter,
                start_date: { [Op.lte]: endDate },
                end_date: { [Op.gte]: startDate }
            },
            include: [{ model: Staff, as: 'user', attributes: ['staffid', 'firstname', 'lastname', 'email', 'employment_type'] }]
        });

        // --- Fetch Time-Off Requests in date range ---
        const timeOffs = await TimeOffRequest.findAll({
            where: {
                ...staffFilter,
                date: { [Op.between]: [startDate, endDate] }
            },
            include: [{ model: Staff, as: 'user', attributes: ['staffid', 'firstname', 'lastname', 'email', 'employment_type'] }]
        });

        // --- Fetch On-Duty Logs in date range ---
        const onDuties = await OnDutyLog.findAll({
            where: {
                ...staffFilter,
                start_time: { [Op.between]: [sUTC, eUTC] }
            },
            include: [{ model: Staff, as: 'user', attributes: ['staffid', 'firstname', 'lastname', 'email', 'employment_type'] }]
        });

        // --- Aggregate per employee ---
        const staffMap = {};
        const unapprovedRecords = [];

        const ensureStaff = (staffId, userData) => {
            if (!staffMap[staffId]) {
                const empType = userData?.employment_type || 'Full-time';
                staffMap[staffId] = {
                    staff_id: staffId,
                    firstname: userData?.firstname || 'Unknown',
                    lastname: userData?.lastname || '',
                    email: userData?.email || '',
                    employment_type: empType,
                    datecreated: userData?.datecreated || null,
                    present_days: 0,
                    work_minutes: 0,
                    leave_days: 0,
                    timeoff_minutes: 0,
                    onduty_minutes: 0,
                    attendance_dates: new Set(),
                    attendance_records: [],
                    leave_days_list: [],
                    timeoff_records: [],
                    onduty_records: [],
                    records: []
                };
            }
        };

        // Populate active staff within scope so all employees are represented
        let baseStaffWhere = { active: 1 };
        if (!canViewAll && canViewSubs) {
            baseStaffWhere.approving_manager_id = req.userId;
        }
        const activeStaffList = await Staff.findAll({
            where: baseStaffWhere,
            attributes: ['staffid', 'firstname', 'lastname', 'email', 'datecreated', 'employment_type']
        });
        activeStaffList.forEach(st => ensureStaff(st.staffid, st));

        // Process Attendance Logs
        attendanceLogs.forEach(log => {
            if (!log.check_in_time) return;
            const sid = log.staff_id;
            ensureStaff(sid, log.user);

            const dStr = log.date || getDateInTimezone(log.check_in_time, reportTz);
            staffMap[sid].attendance_dates.add(dStr);

            let diffMins = 0;
            let durationStr = 'Active / In Progress';
            let durHours = 'Active';
            let t1 = '';
            let t2 = '';

            const f1 = formatDateInTimezone(log.check_in_time, reportTz);
            t1 = f1 ? f1.split(' ')[1].substring(0, 5) : '';

            if (log.check_in_time && log.check_out_time) {
                const diffMs = new Date(log.check_out_time).getTime() - new Date(log.check_in_time).getTime();
                if (diffMs > 0) {
                    diffMins = Math.floor(diffMs / 60000);
                    staffMap[sid].work_minutes += diffMins;
                    const h = Math.floor(diffMins / 60);
                    const min = diffMins % 60;
                    durHours = h > 0 && min > 0 ? `${h}h ${min}m` : (h > 0 ? `${h}h` : (min > 0 ? `${min}m` : '< 1m'));
                    
                    const f2 = formatDateInTimezone(log.check_out_time, reportTz);
                    t2 = f2 ? f2.split(' ')[1].substring(0, 5) : '';
                    durationStr = t1 && t2 ? `${t1} to ${t2} (${durHours})` : durHours;
                }
            } else if (log.check_in_time) {
                durationStr = t1 ? `${t1} (Active)` : 'Active';
            }

            let detailStr = log.phone_model || 'Attendance Log';
            if (log.ip_address && log.ip_address !== '127.0.0.1' && !log.ip_address.startsWith('::ffff:127.')) {
                detailStr += ` (${log.ip_address})`;
            }

            staffMap[sid].attendance_records.push({
                id: log.id,
                date: dStr,
                check_in_time: log.check_in_time,
                check_out_time: log.check_out_time,
                check_in_time_str: t1,
                check_out_time_str: t2 || (log.check_in_time ? 'Active' : '—'),
                duration: durationStr,
                formatted_duration: durHours,
                work_minutes: diffMins,
                phone_model: log.phone_model || 'Web / Kiosk',
                ip_address: log.ip_address || 'N/A',
                latitude: log.latitude,
                longitude: log.longitude,
                status: log.check_out_time ? 'Completed' : 'Active'
            });
        });

        // Calculate leave days (clamped to month boundaries) - Only Approved
        leaves.forEach(leave => {
            if (leave.status === 'Approved') {
                const sid = leave.staff_id;
                ensureStaff(sid, leave.user);

                // Calculate leave days (clamped to month boundaries) - Only Approved
                // Exclude Sundays to match calculateLeaveDays frontend utility
                const parseDateOnly = (dStr) => {
                    const parts = String(dStr).split('-');
                    return new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
                };

                const leaveStart = parseDateOnly(leave.start_date);
                const leaveEnd = parseDateOnly(leave.end_date);
                const monthStart = parseDateOnly(startDate);
                const monthEnd = parseDateOnly(endDate);

                // Find intersection
                const current = new Date(Math.max(leaveStart, monthStart));
                const endLimit = new Date(Math.min(leaveEnd, monthEnd));

                let actualDays = 0;
                while (current <= endLimit) {
                    if (current.getDay() !== 0) { // Not Sunday
                        actualDays++;
                        const yyyy = current.getFullYear();
                        const mm = String(current.getMonth() + 1).padStart(2, '0');
                        const dd = String(current.getDate()).padStart(2, '0');
                        staffMap[sid].leave_days_list.push({
                            date: `${yyyy}-${mm}-${dd}`,
                            days: leave.is_half_day ? 0.5 : 1.0,
                            leave_type: leave.leave_type || 'Leave',
                            reason: leave.reason || 'N/A'
                        });
                    }
                    current.setDate(current.getDate() + 1);
                }
                
                if (leave.is_half_day && actualDays > 0) {
                    actualDays = actualDays - 0.5;
                }
                
                staffMap[sid].leave_days += actualDays;
                if (actualDays > 0) {
                    staffMap[sid].records.push({
                        type: 'Leave',
                        date: leave.start_date === leave.end_date ? leave.start_date : `${leave.start_date} to ${leave.end_date}`,
                        start_date: leave.start_date,
                        end_date: leave.end_date,
                        duration: `${actualDays} day(s)`,
                        detail: leave.leave_type || 'N/A'
                    });
                }
            } else {
                unapprovedRecords.push({
                    type: 'Leave',
                    status: leave.status,
                    staff_name: `${leave.user?.firstname} ${leave.user?.lastname}`,
                    date: leave.start_date
                });
            }
        });

        // Calculate time-off minutes - Only Approved
        timeOffs.forEach(to => {
            if (to.status === 'Approved') {
                const sid = to.staff_id;
                ensureStaff(sid, to.user);

                if (to.start_time && to.end_time) {
                    const [sh, sm] = to.start_time.split(':').map(Number);
                    const [eh, em] = to.end_time.split(':').map(Number);
                    const mins = (eh * 60 + em) - (sh * 60 + sm);
                    if (mins > 0) {
                        staffMap[sid].timeoff_minutes += mins;
                        staffMap[sid].timeoff_records.push({
                            date: to.date,
                            minutes: mins,
                            start_time: to.start_time,
                            end_time: to.end_time,
                            reason: to.reason || 'N/A'
                        });
                        const formatMins = (m) => {
                            const h = Math.floor(m / 60); const min = m % 60;
                            if (h > 0 && min > 0) return `${h}h ${min}m`;
                            if (h > 0) return `${h}h`;
                            return `${min}m`;
                        };
                        staffMap[sid].records.push({
                            type: 'Time-Off',
                            date: to.date,
                            start_time: to.start_time,
                            end_time: to.end_time,
                            duration: `${to.start_time.substring(0,5)} to ${to.end_time.substring(0,5)} (${formatMins(mins)})`,
                            detail: to.reason || 'N/A'
                        });
                    }
                }
            } else {
                unapprovedRecords.push({
                    type: 'Time-Off',
                    status: to.status,
                    staff_name: `${to.user?.firstname} ${to.user?.lastname}`,
                    date: to.date
                });
            }
        });

        // Calculate on-duty minutes - Only Approved
        onDuties.forEach(od => {
            if (od.status === 'Approved') {
                const sid = od.staff_id;
                ensureStaff(sid, od.user);

                if (od.start_time && od.end_time) {
                    const diffMs = new Date(od.end_time).getTime() - new Date(od.start_time).getTime();
                    const mins = Math.floor(diffMs / 60000);
                    if (mins > 0) {
                        staffMap[sid].onduty_minutes += mins;
                        const dStr = getDateInTimezone(od.start_time, reportTz);
                        staffMap[sid].onduty_records.push({
                            date: dStr,
                            minutes: mins,
                            start_time: od.start_time,
                            end_time: od.end_time,
                            client_name: od.client_name,
                            location: od.location,
                            end_location: od.end_location
                        });
                        const formatMins = (m) => {
                            const h = Math.floor(m / 60); const min = m % 60;
                            if (h > 0 && min > 0) return `${h}h ${min}m`;
                            if (h > 0) return `${h}h`;
                            return `${min}m`;
                        };
                        let timeStr = "";
                        try {
                           const d1 = new Date(od.start_time);
                           const d2 = new Date(od.end_time);
                           const t1 = `${String(d1.getHours()).padStart(2, '0')}:${String(d1.getMinutes()).padStart(2, '0')}`;
                           const t2 = `${String(d2.getHours()).padStart(2, '0')}:${String(d2.getMinutes()).padStart(2, '0')}`;
                           timeStr = `${t1} to ${t2} `;
                        } catch(e) {}
                        staffMap[sid].records.push({
                            type: 'On-Duty',
                            date: dStr,
                            start_time: od.start_time,
                            end_time: od.end_time,
                            duration: `${timeStr}(${formatMins(mins)})`,
                            detail: od.end_location
                                ? `${od.client_name || 'N/A'} - ${od.location || 'N/A'} to ${od.end_location}`
                                : `${od.client_name || 'N/A'} - ${od.location || 'N/A'}`
                        });
                    }
                }
            } else {
                unapprovedRecords.push({
                    type: 'On-Duty',
                    status: od.status,
                    staff_name: `${od.user?.firstname} ${od.user?.lastname}`,
                    date: getDateInTimezone(od.start_time, reportTz)
                });
            }
        });

        const { getAttendanceConfig } = require('../utils/attendanceConfig');
        const { calculateMonthlyCompliance, getWeekday } = require('../utils/salaryCompliance.util');
        const { getActiveHolidaysMap } = require('../utils/holiday.helper');
        const attConfig = await getAttendanceConfig();

        // Fetch active company holidays in date range
        const holidaysMap = await getActiveHolidaysMap(startDate, endDate);
        const holidaysList = [];
        holidaysMap.forEach((name, date) => {
            holidaysList.push({
                holiday_date: date,
                holiday_name: name
            });
        });

        // Determine date range for absence calculation (working days till current date)
        const todayStr = getDateInTimezone(new Date(), reportTz);
        const isPastOrCurrent = startDate <= todayStr;
        const effectiveCutoff = endDate < todayStr ? endDate : todayStr;

        // Generate working dates in range [startDate, effectiveCutoff] (excluding Sundays and Company Holidays)
        const workingDatesTillToday = [];
        const sundaysTillToday = [];
        if (attendanceEnabled && isPastOrCurrent) {
            const startParts = startDate.split('-').map(Number);
            const endParts = effectiveCutoff.split('-').map(Number);
            const startD = new Date(startParts[0], startParts[1] - 1, startParts[2]);
            const endD = new Date(endParts[0], endParts[1] - 1, endParts[2]);

            for (let curr = new Date(startD); curr <= endD; curr.setDate(curr.getDate() + 1)) {
                const yyyy = curr.getFullYear();
                const mm = String(curr.getMonth() + 1).padStart(2, '0');
                const dd = String(curr.getDate()).padStart(2, '0');
                const dStr = `${yyyy}-${mm}-${dd}`;

                if (curr.getDay() === 0) { // Sunday (standard weekly off)
                    sundaysTillToday.push({
                        date: dStr,
                        weekday: 'Sun'
                    });
                    continue;
                }

                if (holidaysMap.has(dStr)) continue; // Skip Company Holiday

                workingDatesTillToday.push({
                    date: dStr,
                    weekday: getWeekday(dStr)
                });
            }
        }

        // Convert to array and format hours
        const summary = Object.values(staffMap).map(s => {
            const presentDays = s.attendance_dates ? s.attendance_dates.size : 0;
            
            // Sort individual attendance records chronologically
            s.attendance_records.sort((a, b) => {
                const da = a.date || '';
                const db = b.date || '';
                if (da !== db) return da.localeCompare(db);
                const ta = a.check_in_time ? new Date(a.check_in_time).getTime() : 0;
                const tb = b.check_in_time ? new Date(b.check_in_time).getTime() : 0;
                return ta - tb;
            });

            // Calculate Salary Compliance (Compliant Days) and Day-by-Day Breakdown
            const empType = s.employment_type || 'Full-time';
            const empTargetHours = empType === 'Part-time'
                ? (attConfig.complianceHoursPartTime || 4.5)
                : (attConfig.complianceHoursFullTime || attConfig.complianceHours || 9);

            let compliance = {
                compliant_days: 0,
                non_compliant_days: 0,
                employment_type: empType,
                compliance_hours: empTargetHours,
                quota_summary: {
                    allowed_leave_days: attConfig.allowedLeavePerMonth,
                    allowed_timeoff_minutes: attConfig.allowedTimeOffPerMonth * 60,
                    credited_leave_days: s.leave_days,
                    used_leave_days: s.leave_days,
                    credited_timeoff_minutes: s.timeoff_minutes,
                    used_timeoff_minutes: s.timeoff_minutes
                },
                daily_breakdown: []
            };

            if (attendanceEnabled) {
                compliance = calculateMonthlyCompliance({
                    attendanceRecords: s.attendance_records,
                    leaveDays: s.leave_days_list,
                    timeoffRecords: s.timeoff_records,
                    ondutyRecords: s.onduty_records,
                    employment_type: empType
                }, {
                    complianceHours: empTargetHours,
                    complianceHoursFullTime: attConfig.complianceHoursFullTime || attConfig.complianceHours || 9,
                    complianceHoursPartTime: attConfig.complianceHoursPartTime || 4.5,
                    employmentType: empType,
                    allowedLeavePerMonth: attConfig.allowedLeavePerMonth,
                    allowedTimeOffPerMonth: attConfig.allowedTimeOffPerMonth,
                    holidays: holidaysList,
                    month: m,
                    year: y
                });
            }

            // Calculate Absent Days till current date (only if attendance module is enabled)
            const joinDateStr = s.datecreated ? getDateInTimezone(s.datecreated, reportTz) : null;
            const absentDatesList = [];
            let totalAbsentDays = 0;

            if (attendanceEnabled) {
                workingDatesTillToday.forEach(wd => {
                    const dStr = wd.date;
                    // If employee joined after this date, skip
                    if (joinDateStr && dStr < joinDateStr) {
                        return;
                    }

                    const isPresent = s.attendance_dates && s.attendance_dates.has(dStr);
                    const isOnDuty = (s.onduty_records || []).some(od => od.date === dStr);
                    const isTimeOff = (s.timeoff_records || []).some(to => to.date === dStr);
                    const leaveEntries = (s.leave_days_list || []).filter(lv => lv.date === dStr);
                    const leaveDays = leaveEntries.reduce((sum, lv) => sum + (lv.days || 1), 0);

                    if (isPresent || isOnDuty) {
                        return;
                    }
                    if (leaveDays >= 1.0) {
                        return;
                    }
                    if (leaveDays > 0) {
                        const unexcused = Math.max(0, 1.0 - leaveDays);
                        if (unexcused > 0) {
                            totalAbsentDays += unexcused;
                            absentDatesList.push({
                                date: dStr,
                                weekday: wd.weekday,
                                days: unexcused,
                                detail: `Half-day absence (${leaveDays}d leave, no attendance logged)`
                            });
                        }
                        return;
                    }
                    if (isTimeOff) {
                        return;
                    }

                    // Full-day unexcused absence
                    totalAbsentDays += 1.0;
                    absentDatesList.push({
                        date: dStr,
                        weekday: wd.weekday,
                        days: 1.0,
                        detail: 'Absent (No check-in or approved leave logged)'
                    });
                });

                totalAbsentDays = Math.round(totalAbsentDays * 10) / 10;
            }

            // Build records list for the employee with a single grouped Attendance row at the top
            const recordsList = [...s.records];

            // Add active company holidays to records list
            holidaysList.forEach(h => {
                recordsList.push({
                    type: 'Holiday',
                    date: h.holiday_date,
                    duration: '1 day',
                    detail: h.holiday_name
                });
            });

            // Add absent days and Sundays to daily_breakdown (Tab 1: Salary Consideration Breakdown)
            if (attendanceEnabled) {
                absentDatesList.forEach(ab => {
                    compliance.daily_breakdown.push({
                        date: ab.date,
                        weekday: ab.weekday,
                        type: 'Absent',
                        attendance_minutes: 0,
                        onduty_minutes: 0,
                        timeoff_requested_minutes: 0,
                        timeoff_credited_minutes: 0,
                        timeoff_excess_minutes: 0,
                        effective_work_minutes: 0,
                        leave_days: 0,
                        leave_credited: 0,
                        leave_excess: 0,
                        is_compliant: false,
                        compliant_day_value: 0.0,
                        status_label: 'Non-Compliant',
                        remarks: ab.detail
                    });
                });

                // Add Sundays to daily_breakdown (Weekly Off - Compliant)
                const existingDates = new Set(compliance.daily_breakdown.map(d => d.date));
                let sundaysCompliantDays = 0;
                sundaysTillToday.forEach(sun => {
                    const dStr = sun.date;
                    if (joinDateStr && dStr < joinDateStr) {
                        return;
                    }
                    if (!existingDates.has(dStr)) {
                        compliance.daily_breakdown.push({
                            date: dStr,
                            weekday: sun.weekday,
                            type: 'Sunday',
                            attendance_minutes: 0,
                            onduty_minutes: 0,
                            timeoff_requested_minutes: 0,
                            timeoff_credited_minutes: 0,
                            timeoff_excess_minutes: 0,
                            effective_work_minutes: 0,
                            leave_days: 0,
                            leave_credited: 0,
                            leave_excess: 0,
                            is_compliant: true,
                            compliant_day_value: 1.0,
                            status_label: 'Compliant',
                            remarks: 'Sunday (Weekly Off - Compliant)'
                        });
                        existingDates.add(dStr);
                        sundaysCompliantDays += 1.0;
                    } else {
                        // If Sunday already had an entry (e.g. employee clocked in or requested leave/timeoff)
                        const existingEntry = compliance.daily_breakdown.find(d => d.date === dStr);
                        if (existingEntry && !existingEntry.is_compliant) {
                            const prevVal = existingEntry.compliant_day_value || 0.0;
                            existingEntry.is_compliant = true;
                            existingEntry.compliant_day_value = 1.0;
                            existingEntry.status_label = 'Compliant';
                            existingEntry.remarks = existingEntry.remarks
                                ? `${existingEntry.remarks} • Sunday Weekly Off (Compliant)`
                                : 'Sunday (Weekly Off - Compliant)';
                            sundaysCompliantDays += (1.0 - prevVal);
                            compliance.non_compliant_days = Math.max(0, compliance.non_compliant_days - (1.0 - prevVal));
                        }
                    }
                });

                compliance.compliant_days = Math.round((compliance.compliant_days + sundaysCompliantDays) * 10) / 10;
                compliance.daily_breakdown.sort((a, b) => a.date.localeCompare(b.date));
            }

            if (s.attendance_records.length > 0) {
                const attDates = Array.from(s.attendance_dates).sort();
                const minDate = attDates[0];
                const maxDate = attDates[attDates.length - 1];
                const dateRangeStr = minDate === maxDate ? minDate : `${minDate} to ${maxDate}`;
                
                const h = Math.floor(s.work_minutes / 60);
                const m = s.work_minutes % 60;
                const totalWorkDuration = h > 0 && m > 0 ? `${h}h ${m}m` : (h > 0 ? `${h}h` : (m > 0 ? `${m}m` : (s.attendance_records.length > 0 ? '< 1m' : '0h')));

                recordsList.unshift({
                    type: 'Attendance',
                    is_grouped: true,
                    date: dateRangeStr,
                    start_date: minDate,
                    end_date: maxDate,
                    present_days: presentDays,
                    duration: totalWorkDuration,
                    work_minutes: s.work_minutes,
                    detail: `${s.attendance_records.length} session(s) logged`,
                    sessions: s.attendance_records
                });
            }

            // Sort non-attendance records chronologically while keeping grouped Attendance at the top
            recordsList.sort((a, b) => {
                if (a.type === 'Attendance') return -1;
                if (b.type === 'Attendance') return 1;
                const da = a.date || a.start_date || '';
                const db = b.date || b.start_date || '';
                if (da !== db) return da.localeCompare(db);
                const ta = a.start_time ? new Date(a.start_time).getTime() : 0;
                const tb = b.start_time ? new Date(b.start_time).getTime() : 0;
                return ta - tb;
            });

            return {
                staff_id: s.staff_id,
                firstname: s.firstname,
                lastname: s.lastname,
                email: s.email,
                employment_type: empType,
                target_compliance_hours: empTargetHours,
                present_days: attendanceEnabled ? presentDays : 0,
                absent_days: attendanceEnabled ? totalAbsentDays : 0,
                absent_dates: attendanceEnabled ? absentDatesList : [],
                work_hours: attendanceEnabled ? parseFloat((s.work_minutes / 60).toFixed(1)) : 0,
                work_minutes: attendanceEnabled ? s.work_minutes : 0,
                leave_days: s.leave_days,
                timeoff_hours: parseFloat((s.timeoff_minutes / 60).toFixed(1)),
                timeoff_minutes: s.timeoff_minutes,
                onduty_hours: parseFloat((s.onduty_minutes / 60).toFixed(1)),
                onduty_minutes: s.onduty_minutes,
                holidays_count: holidaysList.length,
                holidays: holidaysList,
                sundays_count: sundaysTillToday.filter(sun => !joinDateStr || sun.date >= joinDateStr).length,
                compliant_days: attendanceEnabled ? compliance.compliant_days : 0,
                non_compliant_days: attendanceEnabled ? Math.round((compliance.non_compliant_days + totalAbsentDays) * 10) / 10 : 0,
                quota_summary: compliance.quota_summary,
                daily_breakdown: compliance.daily_breakdown,
                attendance_records: attendanceEnabled ? s.attendance_records : [],
                records: recordsList
            };
        });

        // Sort by name
        summary.sort((a, b) => `${a.firstname} ${a.lastname}`.localeCompare(`${b.firstname} ${b.lastname}`));

        res.send({
            month: m,
            year: y,
            period: `${startDate} to ${endDate}`,
            evaluated_till: effectiveCutoff,
            today: todayStr,
            attendance_enabled: attendanceEnabled,
            compliance_hours: attendanceEnabled ? attConfig.complianceHours : null,
            compliance_hours_full_time: attendanceEnabled ? (attConfig.complianceHoursFullTime || attConfig.complianceHours) : null,
            compliance_hours_part_time: attendanceEnabled ? attConfig.complianceHoursPartTime : null,
            allowed_leave_per_month: attConfig.allowedLeavePerMonth,
            allowed_time_off_per_month: attConfig.allowedTimeOffPerMonth,
            office_start_time: attConfig.startTime,
            office_end_time: attConfig.endTime,
            holidays: holidaysList,
            holidays_count: holidaysList.length,
            summary
        });

    } catch (err) {
        console.error('Error in getMonthlySummary:', err);
        res.status(500).send({
            message: err.message || "Some error occurred while generating the monthly summary."
        });
    }
};

exports.getDashboardStats = async (req, res) => {
    const { Op } = require("sequelize");
    const AttendanceLog = db.attendance_logs;
    const OnDutyLog = db.on_duty_logs;
    const LeaveRequest = db.leave_requests;
    const TimeOffRequest = db.time_off_requests;
    const Role = db.roles;
    const tz = await getAppTimezone();
    const nowIST = formatDateInTimezone(new Date(), tz);
    const todayDateOnly = nowIST.split(' ')[0];
    const [sUTC, eUTC] = getUTCBounds(todayDateOnly, tz);

    const today = sUTC;
    const yesterday = new Date(sUTC);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayDateOnly = formatDateInTimezone(yesterday, tz).split(' ')[0];

    try {
        // Get current user's role to determine filtering
        const currentUser = await TblStaff.findByPk(req.userId);

        // Get the user's role permissions
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        // Check if user can view all reports (based on role permission)
        const canViewAllReports = userRole && userRole.can_view_reports === 'all';
        const canViewSubordinateReports = userRole && (userRole.can_view_reports === 'subordinates' || userRole.can_view_reports === 'all');

        // If user can only view subordinates, get their reportees
        let reporteeIds = [];
        if (!canViewAllReports && canViewSubordinateReports) {
            const reportees = await TblStaff.findAll({
                attributes: ['staffid'],
                where: { approving_manager_id: req.userId },
                raw: true
            });
            reporteeIds = reportees.map(r => r.staffid);
        }

        // Build staff filter for non-admin users
        let staffFilter = {};
        if (!canViewAllReports) {
            staffFilter = { staff_id: { [Op.in]: reporteeIds } };
        }

        // Fetch staff list first so all widget counts reflect ONLY active staff
        const userStaffFilter = canViewAllReports ? {} : { staffid: { [Op.in]: reporteeIds } };
        const staffList = await TblStaff.findAll({
            where: userStaffFilter,
            attributes: ['staffid', 'role', 'active', 'gender', 'work_mode', 'datecreated'],
            raw: true
        });
        const activeStaffIds = staffList.filter(u => u.active === 1).map(u => u.staffid);
        const activeStaffWhere = { staff_id: { [Op.in]: activeStaffIds } };

        const attendanceEnabled = await isAttendanceModuleEnabled();

        const results = await Promise.all([
            // Total users (for admin: all users, for manager: their reportees)
            canViewAllReports ? TblStaff.count() : TblStaff.count({ where: { approving_manager_id: req.userId } }),
            // New active users added today
            TblStaff.count({
                where: {
                    active: 1,
                    datecreated: { [Op.gte]: today },
                    ...(canViewAllReports ? {} : { approving_manager_id: req.userId })
                }
            }),
            // New active users added yesterday
            TblStaff.count({
                where: {
                    active: 1,
                    datecreated: {
                        [Op.gte]: yesterday,
                        [Op.lt]: today
                    },
                    ...(canViewAllReports ? {} : { approving_manager_id: req.userId })
                }
            }),
            // Distinct active staff attendance from AttendanceLog today
            attendanceEnabled
                ? AttendanceLog.findAll({
                    attributes: [
                        [db.sequelize.fn('COUNT', db.sequelize.fn('DISTINCT', db.sequelize.col('staff_id'))), 'distinct_staff']
                    ],
                    where: {
                        [Op.or]: [
                            { date: todayDateOnly },
                            { check_in_time: { [Op.gte]: today } }
                        ],
                        ...activeStaffWhere
                    },
                    raw: true
                }).then(result => parseInt(result[0]?.distinct_staff) || 0)
                : Promise.resolve(0),
            // Distinct active staff attendance from AttendanceLog yesterday
            attendanceEnabled
                ? AttendanceLog.findAll({
                    attributes: [
                        [db.sequelize.fn('COUNT', db.sequelize.fn('DISTINCT', db.sequelize.col('staff_id'))), 'distinct_staff']
                    ],
                    where: {
                        [Op.or]: [
                            { date: yesterdayDateOnly },
                            { check_in_time: { [Op.gte]: yesterday, [Op.lt]: today } }
                        ],
                        ...activeStaffWhere
                    },
                    raw: true
                }).then(result => parseInt(result[0]?.distinct_staff) || 0)
                : Promise.resolve(0),
            // On duty count (active staff only)
            OnDutyLog.count({
                where: {
                    end_time: null,
                    start_time: { [Op.gte]: today },
                    ...activeStaffWhere
                }
            }),
            // Pending leave approvals (active staff only)
            LeaveRequest.count({
                where: {
                    status: 'Pending',
                    ...activeStaffWhere
                }
            }),
            // Approved leaves (active staff only)
            LeaveRequest.count({
                where: {
                    status: 'Approved',
                    ...activeStaffWhere
                }
            }),
            // Rejected leaves (active staff only)
            LeaveRequest.count({
                where: {
                    status: 'Rejected',
                    ...activeStaffWhere
                }
            }),
            // Pending on-duty approvals (only those that have ended, active staff only)
            OnDutyLog.count({
                where: {
                    status: 'Pending',
                    end_time: { [Op.ne]: null },
                    ...activeStaffWhere
                }
            }),
            // Approved on-duty logs (active staff only)
            OnDutyLog.count({
                where: {
                    status: 'Approved',
                    ...activeStaffWhere
                }
            }),
            // Rejected on-duty logs (active staff only)
            OnDutyLog.count({
                where: {
                    status: 'Rejected',
                    ...activeStaffWhere
                }
            }),
            // Active on-duty logs (end_time is null, active staff only)
            OnDutyLog.count({
                where: {
                    end_time: null,
                    ...activeStaffWhere
                }
            }),
            // Pending time-off (active staff only)
            TimeOffRequest.count({
                where: {
                    status: 'Pending',
                    ...activeStaffWhere
                }
            }),
            // Approved time-off (active staff only)
            TimeOffRequest.count({
                where: {
                    status: 'Approved',
                    ...activeStaffWhere
                }
            }),
            // Rejected time-off (active staff only)
            TimeOffRequest.count({
                where: {
                    status: 'Rejected',
                    ...activeStaffWhere
                }
            }),
            // Active attendance sessions currently clocked in without check-out (active staff only)
            attendanceEnabled
                ? AttendanceLog.count({
                    where: {
                        [Op.or]: [
                            { date: todayDateOnly },
                            { check_in_time: { [Op.gte]: today } }
                        ],
                        check_out_time: null,
                        ...activeStaffWhere
                    }
                })
                : Promise.resolve(0),
            // Completed attendance sessions today (active staff only)
            attendanceEnabled
                ? AttendanceLog.count({
                    where: {
                        [Op.or]: [
                            { date: todayDateOnly },
                            { check_in_time: { [Op.gte]: today } }
                        ],
                        check_out_time: { [Op.ne]: null },
                        ...activeStaffWhere
                    }
                })
                : Promise.resolve(0)
        ]);

        const [
            totalUsers,
            newUsersToday,
            newUsersYesterday,
            presentToday,
            presentYesterday,
            onDuty,
            pendingLeaves,
            approvedLeaves,
            rejectedLeaves,
            pendingOnDuty,
            approvedOnDuty,
            rejectedOnDuty,
            activeOnDuty,
            pendingTimeOff,
            approvedTimeOff,
            rejectedTimeOff,
            activeSessions,
            completedSessions
        ] = results;

        // Calculate new users trend
        let usersTrend = 0;
        if (newUsersYesterday > 0) {
            usersTrend = Math.round(((newUsersToday - newUsersYesterday) / newUsersYesterday) * 100);
        } else if (newUsersToday > 0) {
            usersTrend = 100;
        }

        // Calculate attendance trend percentage
        let presentTrend = 0;
        if (presentYesterday > 0) {
            presentTrend = Math.round(((presentToday - presentYesterday) / presentYesterday) * 100);
        } else if (presentToday > 0) {
            presentTrend = 100;
        }

        const allRoles = await Role.findAll({ attributes: ['id', 'name', 'display_name'], raw: true });
        const roleMap = {};
        allRoles.forEach(r => { roleMap[r.id] = r.display_name || r.name; });

        // Onboarding Pipeline and employee profile metrics (active staff only)
        const profileFilter = activeStaffWhere;
        let employeeProfiles = [];
        try {
            employeeProfiles = await db.employee_profiles.findAll({
                where: profileFilter,
                attributes: ['staff_id', 'onboarding_status', 'date_of_joining', 'date_of_birth', 'age'],
                raw: true
            });
        } catch (e) {
            console.error('Error fetching employee profiles for workforce stats:', e.message);
        }

        const profileMap = {};
        employeeProfiles.forEach(p => {
            if (p.staff_id) profileMap[p.staff_id] = p;
        });

        const onboardingPipeline = {
            Completed: 0,
            Pending_Candidate: 0,
            Pending_HR_Approval: 0,
            Total: employeeProfiles.length
        };
        employeeProfiles.forEach(p => {
            const s = p.onboarding_status || 'Completed';
            onboardingPipeline[s] = (onboardingPipeline[s] || 0) + 1;
        });

        let activeStaff = 0;
        let inactiveStaff = 0;
        const workModes = { Office: 0, 'Work from home': 0, Hybrid: 0 };
        const genderDist = { Male: 0, Female: 0, Other: 0, Unassigned: 0 };
        const roleDistMap = {};

        const now = new Date();
        let totalTenureYears = 0;
        let activeTenureCount = 0;
        const tenureBuckets = { '< 1 Year': 0, '1 - 3 Years': 0, '3 - 5 Years': 0, '5+ Years': 0 };

        let totalAge = 0;
        let ageCount = 0;
        const ageBuckets = { '< 25 Yrs': 0, '25 - 34 Yrs': 0, '35 - 49 Yrs': 0, '50+ Yrs': 0 };

        staffList.forEach(u => {
            if (u.active === 1) {
                activeStaff++;

                // Calculate Tenure & Experience
                const prof = profileMap[u.staffid];
                let joinDate = prof && prof.date_of_joining ? new Date(prof.date_of_joining) : new Date(u.datecreated);
                if (isNaN(joinDate.getTime())) joinDate = new Date(u.datecreated);

                if (!isNaN(joinDate.getTime())) {
                    const diffYears = Math.max(0, (now - joinDate) / (1000 * 60 * 60 * 24 * 365.25));
                    totalTenureYears += diffYears;
                    activeTenureCount++;
                    if (diffYears < 1) tenureBuckets['< 1 Year']++;
                    else if (diffYears < 3) tenureBuckets['1 - 3 Years']++;
                    else if (diffYears < 5) tenureBuckets['3 - 5 Years']++;
                    else tenureBuckets['5+ Years']++;
                }

                // Calculate Age Demographics
                let age = null;
                if (prof && prof.age) {
                    age = parseInt(prof.age, 10);
                } else if (prof && prof.date_of_birth) {
                    const dob = new Date(prof.date_of_birth);
                    if (!isNaN(dob.getTime())) {
                        age = Math.floor((now - dob) / (1000 * 60 * 60 * 24 * 365.25));
                    }
                }

                if (age && !isNaN(age) && age >= 16 && age <= 85) {
                    totalAge += age;
                    ageCount++;
                    if (age < 25) ageBuckets['< 25 Yrs']++;
                    else if (age <= 34) ageBuckets['25 - 34 Yrs']++;
                    else if (age <= 49) ageBuckets['35 - 49 Yrs']++;
                    else ageBuckets['50+ Yrs']++;
                }

                // Only include active staff in work mode, gender, and role distributions
                const wm = u.work_mode || 'Office';
                workModes[wm] = (workModes[wm] || 0) + 1;

                if (u.gender === 'Male') genderDist.Male++;
                else if (u.gender === 'Female') genderDist.Female++;
                else if (u.gender === 'Transgender') genderDist.Other++;
                else genderDist.Unassigned++;

                const rName = roleMap[u.role] || (u.role ? `Role #${u.role}` : 'Unassigned');
                roleDistMap[rName] = (roleDistMap[rName] || 0) + 1;
            } else {
                inactiveStaff++;
            }
        });

        const tenureDistribution = {
            averageYears: activeTenureCount > 0 ? parseFloat((totalTenureYears / activeTenureCount).toFixed(1)) : 0,
            totalActive: activeTenureCount,
            buckets: tenureBuckets
        };

        const ageDistribution = {
            averageAge: ageCount > 0 ? Math.round(totalAge / ageCount) : 0,
            recordedCount: ageCount,
            buckets: ageBuckets
        };

        // Distinct staff attendance completed today (distinct staff with non-null check_out_time)
        const completedStaffCount = attendanceEnabled
            ? await AttendanceLog.findAll({
                attributes: [
                    [db.sequelize.fn('COUNT', db.sequelize.fn('DISTINCT', db.sequelize.col('staff_id'))), 'distinct_staff']
                ],
                where: {
                    [Op.or]: [
                        { date: todayDateOnly },
                        { check_in_time: { [Op.gte]: today } }
                    ],
                    check_out_time: { [Op.ne]: null },
                    ...activeStaffWhere
                },
                raw: true
            }).then(res => parseInt(res[0]?.distinct_staff) || 0)
            : 0;

        // Distinct active staff on approved leave today
        const onLeaveStaffToday = await LeaveRequest.findAll({
            attributes: [
                [db.sequelize.fn('COUNT', db.sequelize.fn('DISTINCT', db.sequelize.col('staff_id'))), 'distinct_staff']
            ],
            where: {
                status: 'Approved',
                start_date: { [Op.lte]: todayDateOnly },
                end_date: { [Op.gte]: todayDateOnly },
                ...activeStaffWhere
            },
            raw: true
        }).then(res => parseInt(res[0]?.distinct_staff) || 0);

        const totalAbsentsStaff = Math.max(0, activeStaff - presentToday - onLeaveStaffToday);
        const inProgressStaff = Math.max(0, presentToday - completedStaffCount);

        const presenceMetrics = {
            totalActiveStaff: activeStaff,
            attendanceCompleted: completedStaffCount,
            attendanceCompletedPct: activeStaff > 0 ? Math.round((completedStaffCount / activeStaff) * 100) : 0,
            inProgress: inProgressStaff,
            inProgressPct: activeStaff > 0 ? Math.round((inProgressStaff / activeStaff) * 100) : 0,
            presentTotal: presentToday,
            presentTotalPct: activeStaff > 0 ? Math.round((presentToday / activeStaff) * 100) : 0,
            leaves: onLeaveStaffToday,
            leavesPct: activeStaff > 0 ? Math.round((onLeaveStaffToday / activeStaff) * 100) : 0,
            totalAbsents: totalAbsentsStaff,
            totalAbsentsPct: activeStaff > 0 ? Math.round((totalAbsentsStaff / activeStaff) * 100) : 0
        };

        // Leave type breakdown (active staff only)
        const leaveTypeCounts = await LeaveRequest.findAll({
            attributes: ['leave_type', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']],
            where: {
                ...activeStaffWhere
            },
            group: ['leave_type'],
            raw: true
        });

        // Punch sources breakdown (active staff only)
        const punchSourceCounts = attendanceEnabled
            ? await AttendanceLog.findAll({
                attributes: ['punch_source', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']],
                where: {
                    ...activeStaffWhere
                },
                group: ['punch_source'],
                raw: true
            })
            : [];

        // Upcoming Holidays (active holidays from today onward)
        const upcomingHolidays = await db.holidays.findAll({
            where: {
                status: 1,
                holiday_date: { [Op.gte]: todayDateOnly }
            },
            order: [['holiday_date', 'ASC']],
            limit: 4,
            raw: true
        });

        // Recent punch activity feed (latest 6 records, active staff only)
        const recentLogs = attendanceEnabled
            ? await AttendanceLog.findAll({
                where: {
                    ...activeStaffWhere
                },
                order: [['id', 'DESC']],
                limit: 6,
                raw: true
            })
            : [];
        const recentStaffIds = [...new Set(recentLogs.map(l => l.staff_id))];
        const recentStaff = await TblStaff.findAll({
            where: { staffid: recentStaffIds },
            attributes: ['staffid', 'firstname', 'lastname'],
            raw: true
        });
        const nameMap = {};
        recentStaff.forEach(s => { nameMap[s.staffid] = `${s.firstname} ${s.lastname}`.trim(); });
        const recentActivity = recentLogs.map(l => ({
            id: l.id,
            staff_id: l.staff_id,
            name: nameMap[l.staff_id] || `Staff #${l.staff_id}`,
            date: l.date,
            check_in_time: l.check_in_time,
            check_out_time: l.check_out_time,
            punch_source: l.punch_source,
            phone_model: l.phone_model
        }));

        res.send({
            // Legacy / backward compatible fields
            totalUsers,
            usersTrend,
            presentToday,
            presentYesterday,
            presentTrend,
            onDuty,
            pendingLeaves,
            approvedLeaves,
            rejectedLeaves,
            pendingOnDuty,
            approvedOnDuty,
            rejectedOnDuty,
            activeOnDuty,
            pendingTimeOff,
            approvedTimeOff,
            rejectedTimeOff,
            pending_leave_requests: pendingLeaves,

            // New enriched People Management & Workforce Metrics for HR & Leadership
            workforce: {
                totalHeadcount: totalUsers,
                activeStaff,
                inactiveStaff,
                todayAttendance: presentToday,
                attendanceRate: activeStaff > 0 ? Math.min(100, Math.round((presentToday / activeStaff) * 100)) : 0,
                activeSessions,
                completedSessions: completedStaffCount,
                presenceMetrics,
                workmodes: workModes,
                workModes,
                genderDistribution: genderDist,
                tenureDistribution,
                ageDistribution,
                qrBadgeAdoption: {
                    registered: activeStaff,
                    pending: 0,
                    rate: 100
                },
                onboardingPipeline,
                roleDistribution: Object.entries(roleDistMap).map(([role, count]) => ({ role, count })),
                punchSources: punchSourceCounts.map(p => ({ source: p.punch_source, count: parseInt(p.count) || 0 })),
                leaveTypes: leaveTypeCounts.map(l => ({ type: l.leave_type, count: parseInt(l.count) || 0 })),
                recentActivity,
                upcomingHolidays: upcomingHolidays.map(h => ({
                    date: h.holiday_date,
                    name: h.holiday_name,
                    status: h.status
                }))
            }
        });
    } catch (err) {
        res.status(500).send({
            message: err.message || "Some error occurred while retrieving dashboard stats."
        });
    }
};

exports.getDailyTrendData = async (req, res) => {
    const { Op } = require("sequelize");
    const AttendanceLog = db.attendance_logs;
    const LeaveRequest = db.leave_requests;
    const OnDutyLog = db.on_duty_logs;
    const Staff = db.user;
    const Role = db.roles;

    const days = parseInt(req.query.days) || 7;
    const startDate = req.query.startDate; // Format: YYYY-MM-DD
    const endDate = req.query.endDate; // Format: YYYY-MM-DD

    try {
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

        const tz = await getAppTimezone();
        const trendData = [];
        let dateStartStr, dateEndStr;

        // Determine the date range to use
        if (startDate && endDate) {
            dateStartStr = startDate;
            dateEndStr = endDate;
        } else {
            const nowInTz = formatDateInTimezone(new Date(), tz);
            const todayStr = nowInTz.split(' ')[0];
            const end = new Date(todayStr + 'T00:00:00');
            const start = new Date(end);
            start.setDate(start.getDate() - (days - 1));

            dateStartStr = start.toISOString().split('T')[0];
            dateEndStr = todayStr;
        }

        // Fetch active holidays map within this range
        const holidaysMap = await getActiveHolidaysMap(dateStartStr, dateEndStr);
        const attendanceEnabled = await isAttendanceModuleEnabled();

        // Generate Dates using noon UTC to avoid local timezone / DST boundary shifts
        let current = new Date(dateStartStr + 'T12:00:00Z');
        const final = new Date(dateEndStr + 'T12:00:00Z');

        while (current <= final) {
            const dateStrISO = current.toISOString().split('T')[0];
            const [yearStr, monthStr, dayStr] = dateStrISO.split('-');
            const displayDateStr = `${dayStr}/${monthStr}/${yearStr.slice(-2)}`;
            const [startOfDay, endOfDay] = getUTCBounds(dateStrISO, tz);

            // Check if Sunday or company holiday
            const isSunday = current.getUTCDay() === 0;
            const isHoliday = holidaysMap.has(dateStrISO);
            const holidayName = holidaysMap.get(dateStrISO) || null;

            // Count distinct staff attendance check-ins on this day
            const attendanceCount = attendanceEnabled
                ? await AttendanceLog.findAll({
                    attributes: [
                        [db.sequelize.fn('COUNT', db.sequelize.fn('DISTINCT', db.sequelize.col('staff_id'))), 'distinct_staff']
                    ],
                    where: {
                        date: dateStrISO,
                        ...(canViewAllReports ? {} : { staff_id: { [Op.in]: reporteeIds } })
                    },
                    raw: true
                }).then(result => parseInt(result[0]?.distinct_staff) || 0)
                : 0;

            // Ignore showing holidays and Sundays ONLY when 0 attendance is recorded.
            // If anyone entered attendance on a holiday or Sunday, include it in the graph.
            if ((isSunday || isHoliday) && attendanceCount === 0) {
                current.setUTCDate(current.getUTCDate() + 1);
                continue;
            }

            // Count approved leaves on this day
            const approvedLeavesCount = await LeaveRequest.count({
                where: {
                    status: 'Approved',
                    updatedAt: {
                        [Op.gte]: startOfDay,
                        [Op.lt]: endOfDay
                    },
                    ...(canViewAllReports ? {} : { staff_id: { [Op.in]: reporteeIds } })
                }
            });

            // Count approved on-duty logs on this day
            const approvedOnDutyCount = await OnDutyLog.count({
                where: {
                    status: 'Approved',
                    updatedAt: {
                        [Op.gte]: startOfDay,
                        [Op.lt]: endOfDay
                    },
                    ...(canViewAllReports ? {} : { staff_id: { [Op.in]: reporteeIds } })
                }
            });

            // Count approved time-off on this day
            const approvedTimeOffCount = await TimeOffRequest.count({
                where: {
                    status: 'Approved',
                    updatedAt: {
                        [Op.gte]: startOfDay,
                        [Op.lt]: endOfDay
                    },
                    ...(canViewAllReports ? {} : { staff_id: { [Op.in]: reporteeIds } })
                }
            });

            trendData.push({
                day: displayDateStr,
                isoDate: dateStrISO,
                attendance: attendanceCount,
                leaves: approvedLeavesCount,
                onDuty: approvedOnDutyCount,
                timeOff: approvedTimeOffCount,
                total: approvedLeavesCount + approvedOnDutyCount + approvedTimeOffCount,
                isSunday,
                isHoliday,
                holidayName
            });

            current.setUTCDate(current.getUTCDate() + 1);
        }

        res.send(trendData);
    } catch (error) {
        console.error('Error fetching daily trend data:', error);
        res.status(500).send({
            message: error.message || "Error occurred while fetching daily trend data."
        });
    }
};

exports.getCalendarEvents = async (req, res) => {
    const { Op } = require("sequelize");
    const LeaveRequest = db.leave_requests;
    const OnDutyLog = db.on_duty_logs;
    const Staff = db.user;

    try {
        const calTz = await getAppTimezone();
        console.log('--- getCalendarEvents Called ---');
        const year = parseInt(req.query.year) || new Date().getFullYear();
        const month = parseInt(req.query.month) || new Date().getMonth() + 1;
        const userId = req.userId; // From JWT token middleware
        console.log(`User ID: ${userId}, Year: ${year}, Month: ${month}`);

        // Get the first and last day of the month
        const firstDay = new Date(year, month - 1, 1);
        const lastDay = new Date(year, month, 0);

        // Format dates for DATEONLY comparison (YYYY-MM-DD) to avoid timezone issues
        const firstDayStr = `${year}-${String(month).padStart(2, '0')}-01`;
        const daysInMonth = new Date(year, month, 0).getDate();
        const lastDayStr = `${year}-${String(month).padStart(2, '0')}-${daysInMonth}`;

        console.log(`Fetching calendar events for range: ${firstDayStr} to ${lastDayStr}`);

        // Get current user's role
        const Role = db.roles;
        const currentUser = await Staff.findByPk(userId);
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;
        const canViewAllSchedules = userRole && userRole.can_manage_schedule === 'all';
        console.log(`Can view all schedules: ${canViewAllSchedules}`);

        // Determine which staff to fetch events for
        let reporteeIds = [];
        if (!canViewAllSchedules) {
            // If user can only view subordinates, get only reportees (staff where approving_manager_id = userId)
            const reportees = await Staff.findAll({
                attributes: ['staffid'],
                where: {
                    approving_manager_id: userId
                },
                raw: true
            });
            reporteeIds = reportees.map(r => r.staffid);
            console.log(`User has ${reporteeIds.length} reportees`);

            if (reporteeIds.length === 0) {
                // User has no reportees, return empty array
                console.log('No reportees found, returning empty events');
                return res.send([]);
            }
        } else {
            console.log('User is Admin/Manager with full access');
        }

        // Build the base where condition for leave requests
        const leaveWhere = {
            status: { [Op.in]: ['Approved', 'Rejected', 'Pending'] },
            [Op.or]: [
                {
                    start_date: {
                        [Op.between]: [firstDay, lastDay]
                    }
                },
                {
                    end_date: {
                        [Op.between]: [firstDay, lastDay]
                    }
                },
                {
                    [Op.and]: [
                        {
                            start_date: {
                                [Op.lte]: firstDay
                            }
                        },
                        {
                            end_date: {
                                [Op.gte]: lastDay
                            }
                        }
                    ]
                }
            ]
        };

        // If user can only view subordinates, filter by reportee IDs
        if (!canViewAllSchedules) {
            leaveWhere.staff_id = { [Op.in]: reporteeIds };
        }

        // Fetch approved leave requests for the month
        const leaveRequests = await LeaveRequest.findAll({
            where: leaveWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['staffid', 'firstname', 'lastname'],
                required: true
            }],
            raw: false
        });
        console.log(`Found ${leaveRequests.length} leave requests`);

        // Create accurate UTC bounds for the whole month in the target timezone
        const firstDayOfMonth = `${year}-${String(month).padStart(2, '0')}-01`;
        const lastDayOfMonth = `${year}-${String(month).padStart(2, '0')}-${new Date(year, month, 0).getDate()}`;
        const [sUTC] = getUTCBounds(firstDayOfMonth, calTz);
        const [, eUTC] = getUTCBounds(lastDayOfMonth, calTz);

        // Build the base where condition for on-duty logs
        // Include all statuses to show complete history
        const onDutyWhere = {
            status: { [Op.in]: ['Approved', 'Rejected', 'Pending'] },
            start_time: {
                [Op.between]: [sUTC, eUTC]
            }
        };

        // If user can only view subordinates, filter by reportee IDs
        if (!canViewAllSchedules) {
            onDutyWhere.staff_id = { [Op.in]: reporteeIds };
        }

        // Fetch approved and pending on-duty logs for the month
        const onDutyLogs = await OnDutyLog.findAll({
            where: onDutyWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['staffid', 'firstname', 'lastname'],
                required: true
            }],
            raw: false
        });
        console.log(`Found ${onDutyLogs.length} on-duty logs`);

        // Build the base where condition for time-off requests
        const timeOffWhere = {
            status: { [Op.in]: ['Approved', 'Rejected', 'Pending'] },
            date: {
                [Op.between]: [firstDayStr, lastDayStr]
            }
        };

        // If user can only view subordinates, filter by reportee IDs
        if (!canViewAllSchedules) {
            timeOffWhere.staff_id = { [Op.in]: reporteeIds };
        }

        console.log('Fetching time-off requests with where:', JSON.stringify(timeOffWhere));

        // Fetch approved and pending time-off requests for the month
        const timeOffRequests = await db.time_off_requests.findAll({
            where: timeOffWhere,
            include: [{
                model: Staff,
                as: 'user',
                attributes: ['staffid', 'firstname', 'lastname'],
                required: true
            }],
            raw: false
        });

        console.log(`Found ${timeOffRequests.length} time-off requests`);


        // Transform leave requests into calendar events

        // Process leave requests and create events for each day
        const events = [];

        const holidaySet = await getActiveHolidaysSetForYear(year);

        leaveRequests.forEach(leave => {
            const startDate = new Date(leave.start_date);
            const endDate = new Date(leave.end_date);

            // For each day in the leave period, create an event (skip Sundays and company holidays)
            for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
                const dateStr = d.toISOString().split('T')[0];
                if (d.getDay() === 0 || holidaySet.has(dateStr)) {
                    continue;
                }
                const staffName = `${leave.user.firstname} ${leave.user.lastname}`;

                events.push({
                    date: dateStr,
                    type: 'leave',
                    staff_name: staffName,
                    title: leave.leave_type,
                    reason: leave.reason,
                    status: leave.status,
                    start_date: leave.start_date,
                    end_date: leave.end_date,
                    is_half_day: leave.is_half_day,
                    rejection_reason: leave.rejection_reason
                });
            }
        });

        // Add active company holidays for the month to calendar events
        try {
            const monthHolidays = await db.holidays.findAll({
                where: {
                    holiday_date: {
                        [Op.between]: [firstDayStr, lastDayStr]
                    },
                    status: 1
                },
                raw: true
            });

            monthHolidays.forEach(h => {
                events.push({
                    date: toDateString(h.holiday_date),
                    type: 'holiday',
                    staff_name: 'Company Holiday',
                    title: h.holiday_name,
                    reason: h.description || 'Public / Company Holiday',
                    status: 'Approved'
                });
            });
        } catch (hErr) {
            console.error("Error fetching holidays for calendar:", hErr);
        }

        // Process on-duty logs
        onDutyLogs.forEach(onDuty => {
            const dateStr = getDateInTimezone(onDuty.start_time, calTz);
            const staffName = `${onDuty.user.firstname} ${onDuty.user.lastname}`;

            // Use purpose field if available, otherwise extract from reason
            let purpose = onDuty.purpose || '';
            let location = onDuty.location || '';

            // If no purpose but reason exists, try to extract from reason format "purpose (location)"
            if (!purpose && onDuty.reason && typeof onDuty.reason === 'string') {
                const reasonMatch = onDuty.reason.match(/^(.+?)\s*\((.+?)\)$/);
                if (reasonMatch) {
                    purpose = reasonMatch[1];
                    location = reasonMatch[2];
                } else {
                    location = onDuty.reason;
                }
            }

            events.push({
                date: dateStr,
                type: 'on_duty',
                staff_name: staffName,
                title: purpose || 'On-Duty',
                reason: onDuty.end_location ? `${location} to ${onDuty.end_location}` : location,
                client_name: onDuty.client_name || null,
                start_time: formatDateInTimezone(onDuty.start_time, calTz),
                end_time: formatDateInTimezone(onDuty.end_time, calTz),
                status: onDuty.status || 'Approved',
                rejection_reason: onDuty.rejection_reason
            });
        });

        // Process time-off requests
        timeOffRequests.forEach(timeOff => {
            // Hande date conversion carefully. timeOff.date is YYYY-MM-DD string or Date object
            let dateStr;
            if (typeof timeOff.date === 'string') {
                dateStr = timeOff.date;
            } else {
                dateStr = new Date(timeOff.date).toISOString().split('T')[0];
            }

            const staffName = `${timeOff.user.firstname} ${timeOff.user.lastname}`;

            events.push({
                date: dateStr,
                type: 'time_off',
                staff_name: staffName,
                title: 'Time-Off',
                reason: timeOff.reason,
                start_time: timeOff.start_time,
                end_time: timeOff.end_time,
                status: timeOff.status,
                rejection_reason: timeOff.rejection_reason
            });
        });

        console.log(`Sending ${events.length} calendar events (Time-Off: ${events.filter(e => e.type === 'time_off').length})`);
        res.send(events);
    } catch (error) {
        console.error('Error in getCalendarEvents:', error);
        res.status(500).send({
            message: error.message || "Error occurred while fetching calendar events."
        });
    }
};

exports.debugCalendarData = async (req, res) => {
    const { Op } = require("sequelize");
    const Staff = db.user;
    const LeaveRequest = db.leave_requests;
    const OnDutyLog = db.on_duty_logs;
    const Role = db.roles;

    try {
        const userId = req.userId;
        const currentUser = await Staff.findByPk(userId);
        const userRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;
        const canViewAllReports = userRole && userRole.can_view_reports === 'all';

        console.log(`\n=== DEBUG CALENDAR DATA ===`);
        console.log(`User ID: ${userId}`);
        console.log(`User Name: ${currentUser?.firstname} ${currentUser?.lastname}`);
        console.log(`Can View All Reports: ${canViewAllReports}`);

        const debugInfo = {
            userId,
            userName: `${currentUser?.firstname} ${currentUser?.lastname}`,
            canViewAllReports,
            reportees: [],
            leaveCounts: {},
            onDutyCounts: {}
        };

        if (!canViewAllReports) {
            // Get reportees
            const reportees = await Staff.findAll({
                attributes: ['staffid', 'firstname', 'lastname', 'reporting_to', 'approving_manager_id'],
                where: {
                    approving_manager_id: userId
                },
                raw: true
            });

            console.log(`Reportees for user ${userId}:`, reportees);
            debugInfo.reportees = reportees;

            if (reportees.length > 0) {
                const reporteeIds = reportees.map(r => r.staffid);

                // Check leave requests
                const leaveCount = await LeaveRequest.count({
                    where: {
                        status: 'Approved',
                        staff_id: { [Op.in]: reporteeIds }
                    }
                });

                // Check on-duty logs
                const onDutyCount = await OnDutyLog.count({
                    where: {
                        status: 'Approved',
                        staff_id: { [Op.in]: reporteeIds }
                    }
                });

                console.log(`Leave requests for reportees: ${leaveCount}`);
                console.log(`On-duty logs for reportees: ${onDutyCount}`);

                debugInfo.leaveCounts.reportees = leaveCount;
                debugInfo.onDutyCounts.reportees = onDutyCount;
            } else {
                // Check all staff and their reporting relationships
                console.log(`No reportees found for manager ${userId}. Checking approving_manager_id values...`);
                const allStaff = await Staff.findAll({
                    attributes: ['staffid', 'firstname', 'lastname', 'reporting_to', 'approving_manager_id'],
                    raw: true
                });
                console.log(`All staff with approving_manager_id:`, allStaff);
                debugInfo.allStaffReportingTo = allStaff;
            }
        } else {
            // Get total counts for admin
            const totalLeave = await LeaveRequest.count({
                where: {
                    status: 'Approved'
                }
            });

            const totalOnDuty = await OnDutyLog.count({
                where: {
                    status: 'Approved'
                }
            });

            console.log(`Total leave requests: ${totalLeave}`);
            console.log(`Total on-duty logs: ${totalOnDuty}`);

            debugInfo.leaveCounts.total = totalLeave;
            debugInfo.onDutyCounts.total = totalOnDuty;
        }

        // For all users (admin or not), show all staff with reporting relationships
        const allStaffWithReporting = await Staff.findAll({
            attributes: ['staffid', 'firstname', 'lastname', 'reporting_to', 'approving_manager_id', 'admin'],
            raw: true
        });
        console.log(`All staff with reporting info:`, allStaffWithReporting);
        debugInfo.allStaffReporting = allStaffWithReporting;

        console.log(`=== END DEBUG ===\n`);

        res.send(debugInfo);
    } catch (error) {
        console.error('Error in debug calendar:', error);
        res.status(500).send({
            message: error.message || "Error in debug calendar data."
        });
    }
};

exports.getUserAvailableYears = async (req, res) => {
    const LeaveRequest = db.leave_requests;
    const OnDutyLog = db.on_duty_logs;
    const TimeOffRequest = db.time_off_requests;
    const AttendanceLog = db.attendance_logs;
    const Staff = db.user;
    const Role = db.roles;

    try {
        const targetUserId = parseInt(req.params.id, 10);
        const requestorId = req.userId;

        const requestor = await Staff.findByPk(requestorId);
        const userRole = requestor?.role ? await Role.findByPk(requestor.role) : null;
        const isAdmin = userRole && userRole.can_manage_users === 'all';
        const canViewAll = userRole && (userRole.can_view_users === 'all' || userRole.can_view_reports === 'all' || userRole.can_manage_schedule === 'all' || isAdmin);

        if (!canViewAll) {
            const targetUser = await Staff.findByPk(targetUserId);
            if (targetUser && targetUser.approving_manager_id !== requestorId && requestorId !== targetUserId) {
                return res.status(403).send({ message: "Access denied. You can only view history for your reportees." });
            }
        }

        const attendanceEnabled = await isAttendanceModuleEnabled();
        const yearsSet = new Set();

        const addYear = (val) => {
            if (!val) return;
            const d = new Date(val);
            if (!isNaN(d.getTime())) {
                const y = d.getFullYear();
                if (y >= 2000 && y <= 2100) yearsSet.add(y);
            } else {
                const strMatch = String(val).match(/^(\d{4})/);
                if (strMatch) {
                    const y = parseInt(strMatch[1], 10);
                    if (y >= 2000 && y <= 2100) yearsSet.add(y);
                }
            }
        };

        const [leaveRows, onDutyRows, timeOffRows, attendanceRows] = await Promise.all([
            LeaveRequest.findAll({
                where: { staff_id: targetUserId },
                attributes: ['start_date', 'end_date'],
                raw: true
            }),
            OnDutyLog.findAll({
                where: { staff_id: targetUserId },
                attributes: ['start_time'],
                raw: true
            }),
            TimeOffRequest.findAll({
                where: { staff_id: targetUserId },
                attributes: ['date'],
                raw: true
            }),
            attendanceEnabled
                ? AttendanceLog.findAll({
                    where: { staff_id: targetUserId },
                    attributes: ['date', 'check_in_time'],
                    raw: true
                })
                : Promise.resolve([])
        ]);

        leaveRows.forEach(r => { addYear(r.start_date); addYear(r.end_date); });
        onDutyRows.forEach(r => addYear(r.start_time));
        timeOffRows.forEach(r => addYear(r.date));
        attendanceRows.forEach(r => { addYear(r.date || r.check_in_time); });

        const years = Array.from(yearsSet).sort((a, b) => b - a);
        return res.status(200).send({ years });
    } catch (err) {
        console.error('Error fetching available years for user:', err);
        return res.status(500).send({ message: err.message || 'Failed to fetch available years.' });
    }
};

exports.getUserYearlyHistory = async (req, res) => {
    console.log("=== getUserYearlyHistory hit ===", req.params.id, req.userId);
    const { Op } = require("sequelize");
    const LeaveRequest = db.leave_requests;
    const OnDutyLog = db.on_duty_logs;
    const TimeOffRequest = db.time_off_requests;
    const Staff = db.user;
    const Role = db.roles;

    try {
        const calTz = await getAppTimezone();
        const year = parseInt(req.query.year) || new Date().getFullYear();
        const targetUserId = parseInt(req.params.id);
        const requestorId = req.userId;

        // Verify requestor permission
        const requestor = await Staff.findByPk(requestorId);
        const userRole = requestor?.role ? await Role.findByPk(requestor.role) : null;
        const isAdmin = userRole && userRole.can_manage_users === 'all';
        const canViewAll = userRole && (userRole.can_view_users === 'all' || userRole.can_view_reports === 'all' || userRole.can_manage_schedule === 'all' || isAdmin);

        console.log(`canViewAll: ${canViewAll}, isAdmin: ${isAdmin}, role:`, userRole ? userRole.toJSON() : null);

        if (!canViewAll) {
            console.log("canViewAll is false, checking target user...");
            const targetUser = await Staff.findByPk(targetUserId);
            if (targetUser && targetUser.approving_manager_id !== requestorId && requestorId !== targetUserId) {
                console.log("Access denied for requestorId:", requestorId, "targetUserId:", targetUserId);
                return res.status(403).send({ message: "Access denied. You can only view history for your reportees." });
            }
        }

        const firstDayStr = `${year}-01-01`;
        const lastDayStr = `${year}-12-31`;

        // Leaves
        const leaveWhere = {
            status: 'Approved',
            staff_id: targetUserId,
            [Op.or]: [
                { start_date: { [Op.between]: [firstDayStr, lastDayStr] } },
                { end_date: { [Op.between]: [firstDayStr, lastDayStr] } },
                {
                    [Op.and]: [
                        { start_date: { [Op.lte]: firstDayStr } },
                        { end_date: { [Op.gte]: lastDayStr } }
                    ]
                }
            ]
        };

        const leaves = await LeaveRequest.findAll({ where: leaveWhere });

        // On-Duty
        const [sUTC] = getUTCBounds(firstDayStr, calTz);
        const [, eUTC] = getUTCBounds(lastDayStr, calTz);
        
        const onDutyWhere = {
            status: 'Approved',
            staff_id: targetUserId,
            start_time: { [Op.between]: [sUTC, eUTC] }
        };
        const onDuties = await OnDutyLog.findAll({ where: onDutyWhere });

        // Time-Off
        const timeOffWhere = {
            status: 'Approved',
            staff_id: targetUserId,
            date: { [Op.between]: [firstDayStr, lastDayStr] }
        };
        const timeOffs = await TimeOffRequest.findAll({ where: timeOffWhere });

        const events = [];

        leaves.forEach(leave => {
            const startDate = new Date(leave.start_date);
            const endDate = new Date(leave.end_date);
            for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
                if (d.getFullYear() === year) {
                    const dateStr = d.toISOString().split('T')[0];
                    events.push({
                        date: dateStr,
                        type: 'leave',
                        title: leave.leave_type,
                        reason: leave.reason,
                        is_half_day: leave.is_half_day
                    });
                }
            }
        });

        onDuties.forEach(onDuty => {
            const dateStr = getDateInTimezone(onDuty.start_time, calTz);
            if (dateStr.startsWith(year.toString())) {
                events.push({
                    date: dateStr,
                    type: 'on_duty',
                    title: onDuty.purpose || 'On-Duty',
                    reason: onDuty.end_location
                        ? `${onDuty.location || 'N/A'} to ${onDuty.end_location}`
                        : (onDuty.location || '')
                });
            }
        });

        timeOffs.forEach(timeOff => {
            let dateStr = typeof timeOff.date === 'string' ? timeOff.date : new Date(timeOff.date).toISOString().split('T')[0];
            if (dateStr.startsWith(year.toString())) {
                events.push({
                    date: dateStr,
                    type: 'time_off',
                    title: 'Time-Off',
                    reason: timeOff.reason
                });
            }
        });

        res.send(events);
    } catch (error) {
        console.error('Error fetching yearly history:', error);
        res.status(500).send({ message: "Error fetching yearly history." });
    }
};

// Yearly attendance history for a single user: which days they were present
// (has a check-in) and which working days they were absent. Rendered in the
// Users page in the same calendar style as the yearly (leave/OD/time-off) history.
exports.getUserAttendanceHistory = async (req, res) => {
    const { Op } = require("sequelize");
    const AttendanceLog = db.attendance_logs;
    const LeaveRequest = db.leave_requests;
    const OnDutyLog = db.on_duty_logs;
    const TimeOffRequest = db.time_off_requests;
    const Staff = db.user;
    const Role = db.roles;

    try {
        const { isAttendanceModuleEnabled } = require('../middleware/moduleGuard');
        if (!(await isAttendanceModuleEnabled())) {
            const year = parseInt(req.query.year) || new Date().getFullYear();
            return res.status(200).send({
                year,
                presentDays: [],
                absentDays: [],
                stats: { totalPresent: 0, totalAbsent: 0, totalWorkingDays: 0 },
                moduleDisabled: true
            });
        }

        const calTz = await getAppTimezone();
        const year = parseInt(req.query.year) || new Date().getFullYear();
        const targetUserId = parseInt(req.params.id);
        const requestorId = req.userId;

        // Verify requestor permission (mirrors getUserYearlyHistory)
        const requestor = await Staff.findByPk(requestorId);
        const userRole = requestor?.role ? await Role.findByPk(requestor.role) : null;
        const isAdmin = userRole && userRole.can_manage_users === 'all';
        const canViewAll = userRole && (userRole.can_view_users === 'all' || userRole.can_view_reports === 'all' || userRole.can_manage_schedule === 'all' || isAdmin);

        if (!canViewAll) {
            const targetUser = await Staff.findByPk(targetUserId);
            if (targetUser && targetUser.approving_manager_id !== requestorId && requestorId !== targetUserId) {
                return res.status(403).send({ message: "Access denied. You can only view history for your reportees." });
            }
        }

        const firstDayStr = `${year}-01-01`;
        const lastDayStr = `${year}-12-31`;
        const [sUTC] = getUTCBounds(firstDayStr, calTz);
        const [, eUTC] = getUTCBounds(lastDayStr, calTz);

        // --- Present days from attendance logs ---
        const logs = await AttendanceLog.findAll({
            where: {
                staff_id: targetUserId,
                check_in_time: { [Op.between]: [sUTC, eUTC] }
            },
            order: [['check_in_time', 'ASC']]
        });

        // Aggregate per local date: earliest check-in, latest check-out
        const presentMap = {};
        logs.forEach(log => {
            if (!log.check_in_time) return;
            const dateStr = getDateInTimezone(log.check_in_time, calTz);
            if (!dateStr.startsWith(year.toString())) return;
            if (!presentMap[dateStr]) {
                presentMap[dateStr] = {
                    date: dateStr,
                    check_in_time: log.check_in_time,
                    check_out_time: log.check_out_time || null
                };
            } else {
                if (log.check_in_time < presentMap[dateStr].check_in_time) {
                    presentMap[dateStr].check_in_time = log.check_in_time;
                }
                if (log.check_out_time && (!presentMap[dateStr].check_out_time || log.check_out_time > presentMap[dateStr].check_out_time)) {
                    presentMap[dateStr].check_out_time = log.check_out_time;
                }
            }
        });
        const present = Object.values(presentMap);

        // --- Excused days (approved leave / on-duty / time-off) so they are not flagged absent ---
        const excusedSet = new Set();

        const leaves = await LeaveRequest.findAll({
            where: {
                status: 'Approved',
                staff_id: targetUserId,
                [Op.or]: [
                    { start_date: { [Op.between]: [firstDayStr, lastDayStr] } },
                    { end_date: { [Op.between]: [firstDayStr, lastDayStr] } },
                    { [Op.and]: [{ start_date: { [Op.lte]: firstDayStr } }, { end_date: { [Op.gte]: lastDayStr } }] }
                ]
            }
        });
        leaves.forEach(leave => {
            const startDate = new Date(leave.start_date);
            const endDate = new Date(leave.end_date);
            for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
                if (d.getFullYear() === year) {
                    excusedSet.add(d.toISOString().split('T')[0]);
                }
            }
        });

        const onDuties = await OnDutyLog.findAll({
            where: { status: 'Approved', staff_id: targetUserId, start_time: { [Op.between]: [sUTC, eUTC] } }
        });
        onDuties.forEach(onDuty => {
            const dateStr = getDateInTimezone(onDuty.start_time, calTz);
            if (dateStr.startsWith(year.toString())) excusedSet.add(dateStr);
        });

        const timeOffs = await TimeOffRequest.findAll({
            where: { status: 'Approved', staff_id: targetUserId, date: { [Op.between]: [firstDayStr, lastDayStr] } }
        });
        timeOffs.forEach(timeOff => {
            const dateStr = typeof timeOff.date === 'string' ? timeOff.date : new Date(timeOff.date).toISOString().split('T')[0];
            if (dateStr.startsWith(year.toString())) excusedSet.add(dateStr);
        });

        // Holidays for the year so they are excused and can be ignored in duration chart
        const { getActiveHolidaysMap } = require('../utils/holiday.helper');
        const holidaysMap = await getActiveHolidaysMap(firstDayStr, lastDayStr);
        const holidays = Array.from(holidaysMap.keys());
        holidays.forEach(hDate => {
            excusedSet.add(hDate);
        });

        // Today (in app timezone) so the frontend does not flag future days as absent
        const todayStr = getDateInTimezone(new Date(), calTz);

        res.send({ 
            present, 
            excused: Array.from(excusedSet), 
            holidays, 
            holidaysMap: Object.fromEntries(holidaysMap), 
            today: todayStr 
        });
    } catch (error) {
        console.error('Error fetching attendance history:', error);
        res.status(500).send({ message: "Error fetching attendance history." });
    }
};

exports.bulkUploadUsers = async (req, res) => {
    const fs = require('fs');
    if (!req.file) {
        return res.status(400).send({ message: "No CSV file uploaded." });
    }

    try {
        const fileContent = fs.readFileSync(req.file.path, 'utf8');
        const lines = fileContent.split(/\r?\n/).filter(line => line.trim() !== "");

        if (lines.length < 2) {
            if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
            return res.status(400).send({ message: "The CSV file must contain a header row and at least one data row." });
        }

        // Custom RFC 4180-compliant CSV row parser
        const parseCSVRow = (line) => {
            const result = [];
            let current = '';
            let inQuotes = false;
            for (let i = 0; i < line.length; i++) {
                const char = line[i];
                if (char === '"') {
                    inQuotes = !inQuotes;
                } else if (char === ',' && !inQuotes) {
                    result.push(current.trim());
                    current = '';
                } else {
                    current += char;
                }
            }
            result.push(current.trim());
            return result.map(val => val.replace(/^"|"$/g, '').trim());
        };

        const headers = parseCSVRow(lines[0]).map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));

        // Locate header indices
        const firstnameIdx = headers.findIndex(h => h === 'firstname' || h === 'first');
        const lastnameIdx = headers.findIndex(h => h === 'lastname' || h === 'last');
        const emailIdx = headers.findIndex(h => h === 'email');
        const activeIdx = headers.findIndex(h => h === 'active' || h === 'status');
        const genderIdx = headers.findIndex(h => h === 'gender' || h === 'sex');

        if (emailIdx === -1 || firstnameIdx === -1 || lastnameIdx === -1) {
            if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
            return res.status(400).send({ message: "Missing required CSV columns. Ensure 'email', 'firstname', and 'lastname' are present in the header row." });
        }

        const EmployeeProfile = db.employee_profiles;
        const ignoredEmails = [];
        const errorLogs = [];
        let createdCount = 0;
        let ignoredCount = 0;
        const processedEmails = new Set();

        for (let i = 1; i < lines.length; i++) {
            const line = lines[i];
            const row = parseCSVRow(line);

            // Handle mismatched columns
            if (row.length < Math.max(emailIdx, firstnameIdx, lastnameIdx) + 1) {
                errorLogs.push(`Row ${i + 1}: Mismatched column count.`);
                continue;
            }

            const email = row[emailIdx]?.trim();
            const firstname = row[firstnameIdx]?.trim();
            const lastname = row[lastnameIdx]?.trim();
            const activeVal = (activeIdx !== -1 && row[activeIdx]) ? row[activeIdx].trim() : "1";
            const genderVal = (genderIdx !== -1 && row[genderIdx]) ? row[genderIdx].trim() : "";

            if (!email || !firstname || !lastname) {
                errorLogs.push(`Row ${i + 1}: Missing email, firstname, or lastname values.`);
                continue;
            }

            // Email validation check
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                errorLogs.push(`Row ${i + 1}: Invalid email format (${email}).`);
                continue;
            }

            const emailLower = email.toLowerCase();
            if (processedEmails.has(emailLower)) {
                errorLogs.push(`Row ${i + 1}: Duplicate email (${email}) in CSV.`);
                continue;
            }

            // Uniqueness Check
            const existingUser = await TblStaff.findOne({ where: { email } });
            if (existingUser) {
                ignoredEmails.push(email);
                ignoredCount++;
                continue;
            }

            processedEmails.add(emailLower);

            // Parse optional values
            const activeInt = (activeVal === '0' || activeVal.toLowerCase() === 'inactive' || activeVal.toLowerCase() === 'false') ? 0 : 1;

            // Normalize gender value
            let gender = "Male";
            if (genderVal) {
                const normalized = genderVal.toLowerCase();
                if (normalized === "female" || normalized === "f") {
                    gender = "Female";
                } else if (normalized === "transgender" || normalized === "trans" || normalized === "t") {
                    gender = "Transgender";
                } else if (normalized === "male" || normalized === "m") {
                    gender = "Male";
                }
            }

            // Generate temporary password as: [first 2 letters of firstname] + [first 2 letters of lastname] + [current year] (all lowercase)
            const cleanPart = (name) => {
                const letters = (name || '').trim().replace(/[^a-zA-Z]/g, '');
                if (letters.length > 0) {
                    return letters.slice(0, 2).toLowerCase();
                }
                return (name || '').trim().slice(0, 2).toLowerCase();
            };
            const fPart = cleanPart(firstname);
            const lPart = cleanPart(lastname);
            const currentYear = new Date().getFullYear();
            const tempPassword = `${fPart}${lPart}${currentYear}`;

            // Create new User in WorkPulse DB
            const newUser = await TblStaff.create({
                firstname,
                lastname,
                email,
                password: bcrypt.hashSync(tempPassword, 8),
                active: activeInt,
                gender,
                abis_access: true, // Default true to allow access to ABIS credentials validation
                role: 4,           // Default employee role
                admin: 0,
                datecreated: new Date()
            });

            // Create default blank onboarding profile to prevent screen render errors
            await EmployeeProfile.create({
                staff_id: newUser.staffid,
                onboarding_status: 'Completed',
                active: 1
            });

            createdCount++;
        }

        // Clean up temporary uploaded file
        if (fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
        }

        // Log bulk import action
        await logActivity({
            admin_id: req.userId,
            action: "CREATE",
            entity: "UserOnboarding",
            description: `Bulk imported ${createdCount} employees via Bulk import method (CSV upload, ignored ${ignoredCount} existing accounts)`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({
            success: true,
            totalProcessed: lines.length - 1,
            createdCount,
            ignoredCount,
            ignoredEmails,
            errors: errorLogs
        });

    } catch (err) {
        console.error("Error bulk uploading users:", err);
        if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
        }
        res.status(500).send({ message: err.message || "An error occurred during bulk upload." });
    }
};

// --- Service Accounts Management ---

exports.getAllServiceAccounts = async (req, res) => {
    try {
        const ServiceAccount = db.service_accounts;
        const Role = db.roles;

        const accounts = await ServiceAccount.findAll({
            include: [
                {
                    model: Role,
                    as: 'role_info',
                    attributes: ['id', 'name', 'display_name']
                }
            ],
            order: [['createdAt', 'DESC']]
        });

        res.json(accounts);
    } catch (err) {
        console.error("Error in getAllServiceAccounts:", err);
        res.status(500).send({ message: err.message });
    }
};

exports.createServiceAccount = async (req, res) => {
    const { name, email, password, role_id, context_path } = req.body;

    if (!name || !email || !password || !role_id) {
        return res.status(400).send({
            message: "All fields (name, username, password, role_id) are required."
        });
    }

    try {
        const username = email.trim();
        // Check if username/email already exists in users or service accounts to prevent duplication
        const existingUser = await db.user.findOne({ where: { email: username } });
        const existingSA = await db.service_accounts.findOne({ where: { email: username } });
        if (existingUser || existingSA) {
            return res.status(409).send({
                message: "Username / Email already exists in the system."
            });
        }

        // Validate role exists
        const role = await db.roles.findByPk(role_id);
        if (!role) {
            return res.status(400).send({ message: "Invalid role specified." });
        }

        // Format context_path if provided
        let formattedContextPath = null;
        if (typeof context_path === 'string' && context_path.trim()) {
            formattedContextPath = context_path.trim();
            if (!formattedContextPath.startsWith('/')) {
                formattedContextPath = '/' + formattedContextPath;
            }
        }

        const hashed = bcrypt.hashSync(password, 8);
        const newSA = await db.service_accounts.create({
            name: name.trim(),
            email: username,
            password: hashed,
            role_id,
            active: true,
            context_path: formattedContextPath
        });

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: 'CREATE',
            entity: 'ServiceAccount',
            entity_id: newSA.id,
            description: `Created service account ${newSA.name} (${newSA.email})`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(201).send({
            message: "Service Account was registered successfully!",
            id: newSA.id
        });
    } catch (err) {
        console.error("Error in createServiceAccount:", err);
        res.status(500).send({ message: err.message });
    }
};

exports.updateServiceAccount = async (req, res) => {
    const { id } = req.params;
    const { name, email, password, role_id, active, context_path } = req.body;

    try {
        const sa = await db.service_accounts.findByPk(id);
        if (!sa) {
            return res.status(404).send({ message: "Service account not found." });
        }

        // If username/email changed, check uniqueness
        if (email && email.trim() !== sa.email) {
            const username = email.trim();
            const existingUser = await db.user.findOne({ where: { email: username } });
            const existingSA = await db.service_accounts.findOne({ where: { email: username } });
            if (existingUser || existingSA) {
                return res.status(409).send({
                    message: "Username / Email already exists in the system."
                });
            }
            sa.email = username;
        }

        if (name) sa.name = name.trim();
        if (role_id) {
            const role = await db.roles.findByPk(role_id);
            if (!role) {
                return res.status(400).send({ message: "Invalid role specified." });
            }
            sa.role_id = role_id;
        }
        if (password) {
            sa.password = bcrypt.hashSync(password, 8);
        }
        if (active !== undefined) {
            sa.active = active;
        }
        if (context_path !== undefined) {
            if (context_path === null || (typeof context_path === 'string' && !context_path.trim())) {
                sa.context_path = null;
            } else if (typeof context_path === 'string') {
                let formattedContextPath = context_path.trim();
                if (!formattedContextPath.startsWith('/')) {
                    formattedContextPath = '/' + formattedContextPath;
                }
                sa.context_path = formattedContextPath;
            }
        }

        await sa.save();

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: 'UPDATE',
            entity: 'ServiceAccount',
            entity_id: sa.id,
            description: `Updated service account ${sa.name} (${sa.email})`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.send({ message: "Service account updated successfully!" });
    } catch (err) {
        console.error("Error in updateServiceAccount:", err);
        res.status(500).send({ message: err.message });
    }
};

exports.deleteServiceAccount = async (req, res) => {
    const { id } = req.params;

    try {
        const sa = await db.service_accounts.findByPk(id);
        if (!sa) {
            return res.status(404).send({ message: "Service account not found." });
        }

        await sa.destroy();

        // Log activity
        await logActivity({
            admin_id: req.userId,
            action: 'DELETE',
            entity: 'ServiceAccount',
            entity_id: id,
            description: `Deleted service account ${sa.name} (${sa.email})`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.send({ message: "Service account deleted successfully!" });
    } catch (err) {
        console.error("Error in deleteServiceAccount:", err);
        res.status(500).send({ message: err.message });
    }
};

/**
 * Get proxy attendance device violation logs (Admin / HR)
 * GET /api/admin/device-violations
 */
exports.getDeviceViolations = async (req, res) => {
    const { status, page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;

    try {
        const whereClause = {};
        if (status) {
            whereClause.status = status;
        }

        const { count, rows } = await db.device_violation_logs.findAndCountAll({
            where: whereClause,
            include: [
                {
                    model: db.user,
                    as: 'attempted_user',
                    attributes: ['staffid', 'firstname', 'lastname', 'email', 'role']
                },
                {
                    model: db.user,
                    as: 'bound_user',
                    attributes: ['staffid', 'firstname', 'lastname', 'email', 'role']
                },
                {
                    model: db.user,
                    as: 'resolver',
                    attributes: ['staffid', 'firstname', 'lastname']
                }
            ],
            order: [['created_at', 'DESC']],
            limit: parseInt(limit),
            offset: parseInt(offset)
        });

        res.status(200).send({
            total: count,
            pages: Math.ceil(count / limit),
            currentPage: parseInt(page),
            violations: rows
        });
    } catch (err) {
        console.error("Error fetching device violations:", err);
        res.status(500).send({ message: err.message || "Failed to fetch device violation logs." });
    }
};

/**
 * Update device violation status (Admin / HR)
 * PUT /api/admin/device-violations/:id
 */
exports.updateDeviceViolationStatus = async (req, res) => {
    const { id } = req.params;
    const { status, hr_notes } = req.body;

    if (!['REPORTED', 'REVIEWED', 'RESOLVED'].includes(status)) {
        return res.status(400).send({ message: "Invalid status value." });
    }

    try {
        const violation = await db.device_violation_logs.findByPk(id);
        if (!violation) {
            return res.status(404).send({ message: "Violation log not found." });
        }

        await violation.update({
            status,
            hr_notes: hr_notes !== undefined ? hr_notes : violation.hr_notes,
            resolved_by: status === 'RESOLVED' ? req.userId : violation.resolved_by,
            resolved_at: status === 'RESOLVED' ? new Date() : violation.resolved_at
        });

        await logActivity({
            admin_id: req.userId,
            action: 'UPDATE',
            entity: 'DeviceViolation',
            entity_id: id,
            affected_user_id: violation.staff_id || null,
            description: `Updated device violation status to ${status} for staff ID ${violation.staff_id}`,
            old_values: { status: violation.status, hr_notes: violation.hr_notes },
            new_values: { status, hr_notes },
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({ message: "Violation status updated successfully.", violation });
    } catch (err) {
        console.error("Error updating violation status:", err);
        res.status(500).send({ message: err.message || "Failed to update violation status." });
    }
};

/**
 * Reset device binding for an employee (Admin / HR)
 * POST /api/admin/reset-employee-device/:staffId
 */
exports.resetEmployeeDevice = async (req, res) => {
    const { staffId } = req.params;
    const { reason } = req.body;

    try {
        const user = await db.user.findOne({ where: { staffid: staffId } });
        if (!user) {
            return res.status(404).send({ message: "Employee not found." });
        }

        const result = await deviceSecurity.resetEmployeeDeviceBinding(staffId, req.userId, reason);

        // Log admin activity
        await logActivity({
            admin_id: req.userId,
            action: 'UPDATE',
            entity: 'EmployeeDevice',
            entity_id: staffId,
            description: `Reset mobile device binding for ${user.firstname} ${user.lastname} (Staff ID: ${staffId}). Reason: ${reason || 'Admin reset'}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({
            message: `Device binding reset successfully for ${user.firstname} ${user.lastname}. They can now bind a new device on their next attendance attempt.`,
            clearedCount: result.count
        });
    } catch (err) {
        console.error("Error resetting employee device:", err);
        res.status(500).send({ message: err.message || "Failed to reset employee device binding." });
    }
};

/**
 * Get change and audit history for a specific staff member
 * GET /api/admin/users/:id/change-history
 */
exports.getStaffChangeHistory = async (req, res) => {
    const { id } = req.params;
    const staffId = parseInt(id);
    const { category = 'all', page = 1, limit = 50, search = '', duration = '30d', startDate = '', endDate = '' } = req.query;

    try {
        const targetUser = await TblStaff.findByPk(staffId);
        if (!targetUser) {
            return res.status(404).send({ message: "Staff member not found." });
        }

        // Check permission: subordinates or all
        const currentUser = await TblStaff.findByPk(req.userId);
        const Role = db.roles;
        const currentUserRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        const perm = currentUserRole?.can_view_change_history;

        const canViewAll = perm === 'all';
        const canViewSubordinates = perm === 'subordinates';

        if (!canViewAll) {
            if (canViewSubordinates) {
                // Must be the staff member themselves or an approving manager
                if (staffId !== req.userId && targetUser.approving_manager_id !== req.userId) {
                    return res.status(403).send({ message: "You only have permission to view your direct subordinates." });
                }
            } else {
                return res.status(403).send({ message: "You do not have permission to view staff history." });
            }
        }

        const Op = db.Sequelize.Op;
        const whereClause = {
            [Op.or]: [
                { affected_user_id: staffId },
                { entity: 'User', entity_id: staffId }
            ],
            action: {
                [Op.notIn]: ['LOGIN', 'LOGOUT', 'BADGE_QR_CHECK_IN', 'BADGE_QR_CHECK_OUT', 'KIOSK_CHECK_IN', 'KIOSK_CHECK_OUT', 'CHECK_IN', 'CHECK_OUT', 'WFH_CHECK_IN', 'WFH_CHECK_OUT']
            }
        };

        // Date duration filter
        if (startDate || endDate) {
            whereClause.createdAt = {};
            const tz = await getAppTimezone();
            if (startDate) {
                const [sUTC] = getUTCBounds(startDate, tz);
                whereClause.createdAt[Op.gte] = sUTC;
            }
            if (endDate) {
                const [, eUTC] = getUTCBounds(endDate, tz);
                whereClause.createdAt[Op.lte] = eUTC;
            }
        } else if (duration && duration !== 'all') {
            const now = new Date();
            if (duration === '7d') {
                whereClause.createdAt = { [Op.gte]: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) };
            } else if (duration === '30d') {
                whereClause.createdAt = { [Op.gte]: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) };
            } else if (duration === '90d') {
                whereClause.createdAt = { [Op.gte]: new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000) };
            } else if (duration === 'this_month') {
                whereClause.createdAt = { [Op.gte]: new Date(now.getFullYear(), now.getMonth(), 1) };
            } else if (duration === 'this_year') {
                whereClause.createdAt = { [Op.gte]: new Date(now.getFullYear(), 0, 1) };
            }
        }

        if (search && search.trim()) {
            whereClause[Op.and] = [
                {
                    [Op.or]: [
                        { description: { [Op.like]: `%${search.trim()}%` } },
                        { action: { [Op.like]: `%${search.trim()}%` } },
                        { entity: { [Op.like]: `%${search.trim()}%` } }
                    ]
                }
            ];
        }

        const ActivityLog = db.activity_logs;
        const rows = await ActivityLog.findAll({
            where: whereClause,
            include: [
                {
                    model: db.user,
                    as: 'admin',
                    attributes: ['staffid', 'firstname', 'lastname', 'email', 'role']
                }
            ],
            order: [['createdAt', 'DESC']],
            limit: 250 // reasonable maximum to categorize and paginate cleanly
        });

        // Fetch all roles for displaying changer's role title
        const allRoles = await Role.findAll();
        const roleMap = {};
        allRoles.forEach(r => { roleMap[r.id] = r.display_name || r.name; });

        // Map and enrich each history event
        const enriched = rows.map(log => {
            const raw = log.toJSON();
            const admin = raw.admin;
            const isSelf = raw.admin_id === staffId;
            const adminRoleName = admin?.role ? (roleMap[admin.role] || `Role #${admin.role}`) : null;

            // Determine categorized tag
            let cat = 'profile';
            let catLabel = 'Profile';
            let iconType = 'profile';

            const desc = (raw.description || '').toLowerCase();
            const newVals = raw.new_values || {};
            const oldVals = raw.old_values || {};
            const roleChanged = Boolean(newVals.role && oldVals.role !== newVals.role);
            const managerChanged = Boolean(newVals.approving_manager && oldVals.approving_manager !== newVals.approving_manager);
            const workModeChanged = Boolean(newVals.work_mode && oldVals.work_mode && String(oldVals.work_mode).trim() !== String(newVals.work_mode).trim());
            const activeChanged = Boolean(newVals.active !== undefined && oldVals.active !== undefined && newVals.active !== oldVals.active);

            const hasOrgDiff = Boolean(
                managerChanged ||
                roleChanged ||
                workModeChanged ||
                activeChanged ||
                desc.includes('reporting manager') ||
                desc.includes('manager from') ||
                desc.includes('role from') ||
                desc.includes('work mode to') ||
                desc.includes('deactivated account') ||
                desc.includes('activated account')
            );

            if (['UserLeaveType', 'LeaveRequest', 'TimeOffRequest'].includes(raw.entity)) {
                cat = 'leave';
                catLabel = 'Leave & Balance';
                iconType = 'leave';
            } else if (hasOrgDiff) {
                cat = 'org';
                catLabel = 'Org Structure';
                iconType = 'org';
            } else if (raw.action === 'PASSWORD_RESET' || raw.action === 'PASSWORD_CHANGE') {
                cat = 'security';
                catLabel = 'Security & Auth';
                iconType = 'security';
            } else if (['AttendanceLog', 'OnDutyLog'].includes(raw.entity)) {
                cat = 'attendance';
                catLabel = 'Attendance & OD';
                iconType = 'attendance';
            } else if (['UserOnboarding', 'UserDeclaration'].includes(raw.entity)) {
                cat = 'profile';
                catLabel = 'Profile & Onboarding';
                iconType = 'profile';
            } else {
                cat = 'profile';
                catLabel = 'Profile & Bio';
                iconType = 'profile';
            }

            // Friendly human readable title
            let actionTitle = raw.action;
            if (raw.entity === 'UserLeaveType') {
                actionTitle = 'Leave Quotas Updated';
            } else if (raw.entity === 'LeaveRequest') {
                actionTitle = raw.action === 'APPROVE' ? 'Leave Request Approved' : (raw.action === 'REJECT' ? 'Leave Request Rejected' : 'Leave Request Submitted');
            } else if (raw.entity === 'TimeOffRequest') {
                actionTitle = raw.action === 'APPROVE' ? 'Time-Off Approved' : (raw.action === 'REJECT' ? 'Time-Off Rejected' : 'Time-Off Request Submitted');
            } else if (raw.entity === 'OnDutyLog') {
                actionTitle = raw.action === 'APPROVE' ? 'On-Duty Visit Approved' : (raw.action === 'REJECT' ? 'On-Duty Request Rejected' : 'On-Duty Logged');
            } else if (raw.entity === 'AttendanceLog') {
                actionTitle = raw.action === 'CREATE' ? 'Manual Attendance Added' : 'Attendance Log Adjusted';
            } else if (raw.action === 'PASSWORD_RESET' || raw.action === 'PASSWORD_CHANGE') {
                actionTitle = 'Password Reset by Admin';
            } else if (cat === 'org') {
                if (managerChanged || desc.includes('reporting manager') || desc.includes('manager from')) {
                    actionTitle = 'Reporting Manager Updated';
                } else if (roleChanged || desc.includes('role from')) {
                    actionTitle = 'Staff Role Updated';
                } else if (workModeChanged || desc.includes('work mode to')) {
                    actionTitle = 'Work Mode Updated';
                } else if (activeChanged || desc.includes('deactivated account') || desc.includes('activated account')) {
                    actionTitle = 'Account Status Changed';
                } else {
                    actionTitle = 'Org Structure Updated';
                }
            } else if (raw.entity === 'User' && raw.action === 'CREATE') {
                actionTitle = 'User Account Created';
            } else if (raw.entity === 'UserOnboarding') {
                if (desc.includes('no changes') || desc.includes('saved with no changes') || desc.includes('reviewed')) {
                    actionTitle = 'Profile Reviewed / Saved';
                } else if (desc.includes('activation email') || desc.includes('welcome')) {
                    actionTitle = 'Welcome Email Sent';
                } else if (raw.new_values && Object.keys(raw.new_values).length > 0) {
                    actionTitle = 'Profile Details Updated';
                } else {
                    actionTitle = 'Joining Profile Saved';
                }
            } else if (raw.entity === 'UserDeclaration') {
                actionTitle = 'Employee Declaration Signed';
            } else {
                actionTitle = 'Staff Profile Updated';
            }

            return {
                id: raw.id,
                action: raw.action,
                actionTitle,
                entity: raw.entity,
                category: cat,
                categoryLabel: catLabel,
                iconType,
                description: raw.description,
                old_values: raw.old_values,
                new_values: raw.new_values,
                createdAt: raw.createdAt,
                changer: {
                    id: raw.admin_id,
                    name: isSelf 
                        ? `${targetUser.firstname} ${targetUser.lastname} (Self)` 
                        : (admin ? `${admin.firstname} ${admin.lastname}` : `Admin #${raw.admin_id}`),
                    email: admin?.email || null,
                    role: isSelf ? 'Employee (Self)' : (adminRoleName || 'Administrator'),
                    isSelf
                }
            };
        });

        // Compute counts across all categories
        const counts = {
            all: enriched.length,
            leave: enriched.filter(e => e.category === 'leave').length,
            org: enriched.filter(e => e.category === 'org').length,
            profile: enriched.filter(e => e.category === 'profile' || e.category === 'security').length,
            attendance: enriched.filter(e => e.category === 'attendance').length
        };

        // Filter by category if requested
        let filtered = enriched;
        if (category === 'leave') {
            filtered = enriched.filter(e => e.category === 'leave');
        } else if (category === 'org') {
            filtered = enriched.filter(e => e.category === 'org');
        } else if (category === 'profile') {
            filtered = enriched.filter(e => e.category === 'profile' || e.category === 'security');
        } else if (category === 'attendance') {
            filtered = enriched.filter(e => e.category === 'attendance');
        }

        const pageSize = parseInt(limit);
        const currentPage = parseInt(page);
        const startIndex = (currentPage - 1) * pageSize;
        const pagedItems = filtered.slice(startIndex, startIndex + pageSize);

        res.status(200).send({
            success: true,
            counts,
            total: filtered.length,
            page: currentPage,
            limit: pageSize,
            totalPages: Math.ceil(filtered.length / pageSize),
            history: pagedItems
        });

    } catch (err) {
        console.error("Error in getStaffChangeHistory:", err);
        res.status(500).send({ message: err.message || "Failed to retrieve staff change history." });
    }
};

