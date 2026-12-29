const jwt = require("jsonwebtoken");
const config = process.env;

const verifyToken = (req, res, next) => {
    let token = req.headers["x-access-token"] || req.query.token;

    if (!token) {
        return res.status(403).send({
            message: "No token provided!"
        });
    }

    jwt.verify(token, config.JWT_SECRET, (err, decoded) => {
        if (err) {
            // Service accounts never expire: if an older token expired, still accept it if decoded signature was valid
            if (err.name === 'TokenExpiredError') {
                const decodedUnsafe = jwt.decode(token);
                if (decodedUnsafe && decodedUnsafe.isServiceAccount) {
                    req.userId = decodedUnsafe.id;
                    req.isServiceAccount = true;
                    return next();
                }
            }
            return res.status(401).send({
                message: "Unauthorized!"
            });
        }
        req.userId = decoded.id;
        req.isServiceAccount = !!decoded.isServiceAccount;
        next();
    });
};

const db = require("../models");
const User = db.user;
const Role = db.roles;

/**
 * Helper to fetch Role based on whether it is a Service Account or a standard User.
 * Ensures the account/user is active before granting role access.
 */
const getRoleForRequest = async (req) => {
    const userId = req.userId;
    if (!userId) return null;

    if (req.isServiceAccount) {
        const account = await db.service_accounts.findByPk(userId);
        if (!account || !account.active) return null;
        return await Role.findByPk(account.role_id);
    } else {
        const user = await User.findByPk(userId);
        if (!user || user.active == 0 || user.active === false || user.active === '0') return null;
        return await Role.findByPk(user.role);
    }
};

/**
 * Middleware to check if user has approval permissions (can approve leave or onduty)
 * This replaces the old hardcoded isManagerOrAdmin check
 * NOTE: Legacy admin flag has been deprecated - all permissions are now role-based
 */
const isManagerOrAdmin = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        // For enum permissions, check if they're not 'none'
        if (
            (role.can_approve_leave && role.can_approve_leave !== 'none') ||
            (role.can_approve_onduty && role.can_approve_onduty !== 'none') ||
            (role.can_approve_timeoff && role.can_approve_timeoff !== 'none') ||
            (role.can_manage_users && role.can_manage_users !== 'none')
        ) {
            next();
            return;
        }

        res.status(403).send({
            message: "Require Manager or Admin Role!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

/**
 * Middleware to check if user has admin permissions (can manage users)
 * This replaces the old hardcoded isAdmin check
 * NOTE: Legacy admin flag has been deprecated - all permissions are now role-based
 */
const isAdmin = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        // For enum, check if it's 'all' (full admin access)
        if (role.can_manage_users === 'all') {
            next();
            return;
        }

        res.status(403).send({
            message: "Require Admin Role!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

/**
 * Middleware to check if user has Admin or higher hierarchy role (Super Admin = 0, Admin = 1)
 */
const isAdminOrAbove = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        // Hierarchy level 0 = Super Admin, 1 = Admin
        if (role.hierarchy_level !== null && role.hierarchy_level !== undefined && role.hierarchy_level <= 1) {
            req.callerRole = role;
            next();
            return;
        }

        res.status(403).send({
            message: "Require Admin or Super Admin Role!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};


/**
 * Middleware to check if user can access webapp
 * Based on role hierarchy or any management/approval permissions
 * NOTE: Legacy admin flag has been deprecated - all permissions are now role-based
 */
const canAccessWebApp = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (
            role.can_access_webapp ||
            (role.can_approve_leave && role.can_approve_leave !== 'none') ||
            (role.can_approve_onduty && role.can_approve_onduty !== 'none') ||
            (role.can_approve_timeoff && role.can_approve_timeoff !== 'none') ||
            (role.can_manage_users && role.can_manage_users !== 'none') ||
            role.can_manage_leave_types ||
            (role.can_view_reports && role.can_view_reports !== 'none')
        ) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to access this system!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

/**
 * Middleware to check if user can view dashboard items
 */
const canViewDashboard = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_view_dashboard === true || role.can_view_dashboard == 1 || role.can_view_dashboard === 'true') {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view dashboard items!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

/**
 * Middleware to check if user can manage leave types
 * NOTE: Legacy admin flag has been deprecated - all permissions are now role-based
 */
const canManageLeaveTypes = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_leave_types == true) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to manage leave types!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

/**
 * Middleware to check if user can manage holidays
 */
const canManageHolidays = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_holidays == true) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to manage holidays!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

/**
 * Middleware to check if user can view activities
 * Stores the permission level in req.activityPermission for use in controller
 * NOTE: Legacy admin flag has been deprecated - all permissions are now role-based
 */
const canViewActivities = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_view_activities && role.can_view_activities !== 'none') {
            req.activityPermission = role.can_view_activities;
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view activities!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageRoles = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_roles == true) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to manage roles!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageEmailSettings = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_email_settings == true) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to manage email settings!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageUsers = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_users === 'all' || role.can_manage_users === 'subordinates') {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to manage users!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageOnboarding = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_onboarding === true) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to manage onboarding!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageOnboardingOrUsers = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (
            role.can_manage_onboarding === true ||
            role.can_manage_users === 'all' ||
            role.can_manage_users === 'subordinates'
        ) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to edit employee profiles!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageManualAttendance = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_manual_attendance === true || role.hierarchy_level <= 1) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to manage manual attendance!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

/**
 * Middleware to check if user can view users (read-only access)
 * Allows access if user has can_view_users OR can_manage_users permission
 * NOTE: Legacy admin flag has been deprecated - all permissions are now role-based
 */
const canViewUsers = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        // Allow if user has view OR manage OR onboarding permission
        if (
            role.can_view_users === 'all' || role.can_view_users === 'subordinates' ||
            role.can_manage_users === 'all' || role.can_manage_users === 'subordinates' ||
            role.can_manage_onboarding === true
        ) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view users!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canViewLeaveBalance = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (
            (role.can_view_users && role.can_view_users !== 'none') ||
            (role.can_manage_users && role.can_manage_users !== 'none') ||
            (role.can_approve_leave && role.can_approve_leave !== 'none') ||
            (role.can_approve_onduty && role.can_approve_onduty !== 'none') ||
            (role.can_approve_timeoff && role.can_approve_timeoff !== 'none')
        ) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view user leave balance!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canViewChangeHistory = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        const perm = role.can_view_change_history;
        if (perm === 'all' || perm === 'subordinates') {
            req.changeHistoryPermission = perm;
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view staff change history!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canViewReports = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_view_reports === 'all' || role.can_view_reports === 'subordinates') {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view reports!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageActiveOnDuty = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_active_onduty === 'all' || role.can_manage_active_onduty === 'subordinates') {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to manage active on-duty!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canApproveTimeOff = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_approve_timeoff === 'all' || role.can_approve_timeoff === 'subordinates') {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to approve time-off requests!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageSchedule = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_schedule === 'all' || role.can_manage_schedule === 'subordinates') {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view/manage schedule!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canAccessAttendancePortal = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_access_attendance_portal == true || role.can_access_kiosk == true) {
            next();
            return;
        }
        res.status(403).send({
            message: "You don't have permission to access the attendance portal!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};


const canViewAttendanceReport = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_view_attendance_report === 'all' || role.can_view_attendance_report === 'subordinates') {
            next();
            return;
        }
        res.status(403).send({
            message: "You don't have permission to view attendance reports!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canEditAttendance = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        // Check explicit can_edit_attendance first if defined
        if (role.can_edit_attendance !== undefined && role.can_edit_attendance !== null) {
            if (role.can_edit_attendance === 'all' || role.can_edit_attendance === 'subordinates') {
                req.attendanceEditScope = role.can_edit_attendance;
                next();
                return;
            }
            return res.status(403).send({
                message: "You don't have permission to edit attendance records!"
            });
        }

        // Legacy fallback only if can_edit_attendance is unconfigured
        if (role.can_manage_attendance === 'all' || role.can_manage_attendance === 'subordinates') {
            req.attendanceEditScope = role.can_manage_attendance;
            next();
            return;
        }
        res.status(403).send({
            message: "You don't have permission to edit attendance records!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canDeleteAttendance = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        // Check explicit can_delete_attendance first if defined
        if (role.can_delete_attendance !== undefined && role.can_delete_attendance !== null) {
            if (role.can_delete_attendance === 'all' || role.can_delete_attendance === 'subordinates') {
                req.attendanceDeleteScope = role.can_delete_attendance;
                next();
                return;
            }
            return res.status(403).send({
                message: "You don't have permission to delete attendance records!"
            });
        }

        // Legacy fallback only if can_delete_attendance is unconfigured
        if (role.can_manage_attendance === 'all' || role.can_manage_attendance === 'subordinates') {
            req.attendanceDeleteScope = role.can_manage_attendance;
            next();
            return;
        }
        res.status(403).send({
            message: "You don't have permission to delete attendance records!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageAttendance = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        const hasEdit = role.can_edit_attendance === 'all' || role.can_edit_attendance === 'subordinates';
        const hasDelete = role.can_delete_attendance === 'all' || role.can_delete_attendance === 'subordinates';
        const explicitConfigured = (role.can_edit_attendance !== undefined && role.can_edit_attendance !== null) ||
                                   (role.can_delete_attendance !== undefined && role.can_delete_attendance !== null);

        if (hasEdit || hasDelete) {
            next();
            return;
        }

        // Only fall back to legacy if neither edit nor delete was explicitly defined
        if (!explicitConfigured && (role.can_manage_attendance === 'all' || role.can_manage_attendance === 'subordinates')) {
            next();
            return;
        }
        res.status(403).send({
            message: "You don't have permission to manage attendance records!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canViewBirthdays = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_view_birthdays == true) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view staff birthdays!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canViewAnniversaries = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_view_anniversaries == true) {
            next();
            return;
        }

        res.status(403).send({
            message: "You don't have permission to view staff work anniversaries!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const canManageServiceAccounts = async (req, res, next) => {
    try {
        const role = await getRoleForRequest(req);
        if (!role) {
            return res.status(403).send({ message: "User or Role not found or account is inactive." });
        }

        if (role.can_manage_service_accounts == true) {
            next();
            return;
        }
        res.status(403).send({
            message: "You don't have permission to manage service accounts!"
        });
    } catch (error) {
        console.error('Auth middleware error:', error);
        return res.status(500).send({
            message: "Unable to validate User role!"
        });
    }
};

const authJwt = {
    verifyToken: verifyToken,
    isManagerOrAdmin: isManagerOrAdmin,
    isAdmin: isAdmin,
    isAdminOrAbove: isAdminOrAbove,
    canAccessWebApp: canAccessWebApp,
    canViewDashboard: canViewDashboard,
    canManageLeaveTypes: canManageLeaveTypes,
    canManageHolidays: canManageHolidays,
    canViewActivities: canViewActivities,
    canManageRoles: canManageRoles,
    canManageEmailSettings: canManageEmailSettings,
    canManageUsers: canManageUsers,
    canManageServiceAccounts: canManageServiceAccounts,
    canManageOnboarding: canManageOnboarding,
    canManageOnboardingOrUsers: canManageOnboardingOrUsers,
    canManageManualAttendance: canManageManualAttendance,
    canViewUsers: canViewUsers,
    canViewLeaveBalance: canViewLeaveBalance,
    canViewChangeHistory: canViewChangeHistory,
    canViewReports: canViewReports,
    canManageActiveOnDuty: canManageActiveOnDuty,
    canManageSchedule: canManageSchedule,
    canApproveTimeOff: canApproveTimeOff,
    canAccessAttendancePortal: canAccessAttendancePortal,
    canViewAttendanceReport: canViewAttendanceReport,
    canManageAttendance: canManageAttendance,
    canEditAttendance: canEditAttendance,
    canDeleteAttendance: canDeleteAttendance,
    canViewBirthdays: canViewBirthdays,
    canViewAnniversaries: canViewAnniversaries,
    canManageSystemSettings: async (req, res, next) => {
        try {
            const role = await getRoleForRequest(req);
            if (!role) {
                return res.status(403).send({ message: "User or Role not found or account is inactive." });
            }

            if (role.can_manage_system_settings === 'all') {
                next();
                return;
            }

            res.status(403).send({
                message: "You don't have permission to manage system settings!"
            });
        } catch (error) {
            console.error('Auth middleware error:', error);
            return res.status(500).send({
                message: "Unable to validate User role!"
            });
        }
    },
    canManageModules: async (req, res, next) => {
        try {
            const role = await getRoleForRequest(req);
            if (!role) {
                return res.status(403).send({ message: "User or Role not found or account is inactive." });
            }

            if (role.can_manage_modules == true) {
                next();
                return;
            }

            res.status(403).send({
                message: "You don't have permission to manage module configuration!"
            });
        } catch (error) {
            console.error('Auth middleware error:', error);
            return res.status(500).send({
                message: "Unable to validate User role!"
            });
        }
    },
    canManageSystemSettingsOrModules: async (req, res, next) => {
        try {
            const role = await getRoleForRequest(req);
            if (!role) {
                return res.status(403).send({ message: "User or Role not found or account is inactive." });
            }

            const { key, category } = req.body || {};
            const isModule = category === 'modules' || (key && key.startsWith('module_'));
            const CRON_SETTING_KEYS = new Set([
                'enable_pending_request_reminders',
                'pending_request_reminder_days',
                'pending_request_reminder_schedule',
                'enable_birthday_notifications',
                'enable_birthday_wish_emails',
                'birthday_notification_schedule',
                'birthday_digest_recipient_roles',
                'enable_anniversary_notifications',
                'enable_anniversary_wish_emails',
                'anniversary_notification_schedule',
                'anniversary_digest_recipient_roles'
            ]);
            const isCronSetting = key && CRON_SETTING_KEYS.has(key);

            if (isModule) {
                if (role.can_manage_modules == true) {
                    next();
                    return;
                }
                return res.status(403).send({
                    message: "You don't have permission to manage module configuration!"
                });
            }

            if (isCronSetting && role.can_manage_crons == true) {
                next();
                return;
            }

            if (role.can_manage_system_settings === 'all') {
                next();
                return;
            }

            res.status(403).send({
                message: "You don't have permission to manage system settings!"
            });
        } catch (error) {
            console.error('Auth middleware error:', error);
            return res.status(500).send({
                message: "Unable to validate User role!"
            });
        }
    },
    canManageCrons: async (req, res, next) => {
        try {
            const role = await getRoleForRequest(req);
            if (!role) {
                return res.status(403).send({ message: "User or Role not found or account is inactive." });
            }

            if (role.can_manage_crons == true) {
                next();
                return;
            }

            res.status(403).send({
                message: "You don't have permission to manage cron jobs or view cron audit logs!"
            });
        } catch (error) {
            console.error('Auth middleware error:', error);
            return res.status(500).send({
                message: "Unable to validate User role!"
            });
        }
    },
    canManageAppDistribution: async (req, res, next) => {
        try {
            const role = await getRoleForRequest(req);
            if (!role) {
                return res.status(403).send({ message: "User or Role not found or account is inactive." });
            }

            if (role.can_manage_app_distribution == true) {
                next();
                return;
            }

            res.status(403).send({
                message: "You don't have permission to manage App Distribution!"
            });
        } catch (error) {
            console.error('Auth middleware error:', error);
            return res.status(500).send({
                message: "Unable to validate User role!"
            });
        }
    }
};
module.exports = authJwt;
