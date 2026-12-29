const db = require("../models");
const Role = db.roles;
const User = db.user;
const { Op } = require("sequelize");
const { logActivity, getClientIp, getUserAgent } = require("../utils/activity.logger");

// Get all roles
exports.findAll = async (req, res) => {
    try {
        // Fetch the current user and their role to determine permission level
        const currentUser = await User.findByPk(req.userId);
        const callerRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;
        const isRoleManager = callerRole && callerRole.can_manage_roles === true;

        // If user has can_manage_roles permission, return all fields
        // Otherwise, return only safe fields needed for display name lookups
        const roles = await Role.findAll({
            order: [['hierarchy_level', 'ASC'], ['id', 'ASC']]
        });
        res.json(roles);
    } catch (error) {
        console.error('Error fetching roles:', error);
        res.status(500).json({
            message: "Error fetching roles",
            error: error.message
        });
    }
};

// Get single role by ID
exports.findOne = async (req, res) => {
    try {
        const id = req.params.id;
        const role = await Role.findByPk(id);

        if (!role) {
            return res.status(404).json({ message: "Role not found" });
        }

        res.json(role);
    } catch (error) {
        console.error('Error fetching role:', error);
        res.status(500).json({
            message: "Error fetching role",
            error: error.message
        });
    }
};

// Create new role
exports.create = async (req, res) => {
    try {
        const {
            name,
            display_name,
            description,
            hierarchy_level,
            can_approve_leave,
            can_approve_onduty,
            can_approve_timeoff,
            can_manage_users,
            can_view_users,
            can_view_change_history,
            can_manage_leave_types,
            can_manage_holidays,
            can_view_reports,
            can_manage_active_onduty,
            can_manage_schedule,
            can_view_activities,
            can_access_webapp,
            can_view_dashboard,
            can_manage_roles,
            can_manage_service_accounts,
            can_manage_modules,
            can_manage_crons,
            can_manage_app_distribution,
            can_manage_email_settings,
            can_manage_onboarding,
            can_manage_manual_attendance,
            can_view_birthdays,
            can_view_anniversaries,
            can_manage_system_settings,
            can_access_attendance_portal,
            can_view_attendance_report,
            can_manage_attendance,
            can_edit_attendance,
            can_delete_attendance,
            active
        } = req.body;

        // Validate required fields
        if (!name || !display_name) {
            return res.status(400).json({
                message: "Name and display name are required"
            });
        }

        // Check if role name already exists
        const existingRole = await Role.findOne({ where: { name } });
        if (existingRole) {
            return res.status(400).json({
                message: "Role name already exists"
            });
        }

        const role = await Role.create({
            name,
            display_name,
            description,
            hierarchy_level: hierarchy_level || 999,
            // Hierarchical permissions - 'none', 'subordinates', 'all'
            can_approve_leave: can_approve_leave || 'none',
            can_approve_onduty: can_approve_onduty || 'none',
            can_approve_timeoff: can_approve_timeoff || 'none',
            can_manage_users: can_manage_users || 'none',
            can_view_users: can_view_users || 'none',
            can_view_change_history: can_view_change_history || 'none',
            can_view_reports: can_view_reports || 'none',
            can_manage_active_onduty: can_manage_active_onduty || 'none',
            can_manage_schedule: can_manage_schedule || 'none',
            can_view_activities: can_view_activities || 'none',
            // Global permissions - boolean
            can_manage_leave_types: can_manage_leave_types || false,
            can_manage_holidays: can_manage_holidays || false,
            can_access_webapp: can_access_webapp || false,
            can_view_dashboard: can_view_dashboard !== undefined ? can_view_dashboard : false,
            can_manage_roles: can_manage_roles || false,
            can_manage_service_accounts: can_manage_service_accounts || false,
            can_manage_modules: can_manage_modules || false,
            can_manage_crons: can_manage_crons || false,
            can_manage_app_distribution: can_manage_app_distribution || false,
            can_manage_email_settings: can_manage_email_settings || false,
            can_manage_onboarding: (name === 'manager' || name === 'employee') ? false : (can_manage_onboarding || false),
            can_manage_manual_attendance: can_manage_manual_attendance || false,
            can_view_birthdays: can_view_birthdays || false,
            can_view_anniversaries: can_view_anniversaries || false,
            can_manage_system_settings: can_manage_system_settings || 'none',
            can_access_attendance_portal: can_access_attendance_portal || false,
            can_view_attendance_report: can_view_attendance_report || 'none',
            can_edit_attendance: can_edit_attendance || 'none',
            can_delete_attendance: can_delete_attendance || 'none',
            can_manage_attendance: (
                (can_edit_attendance === 'all' || can_delete_attendance === 'all') ? 'all' :
                (can_edit_attendance === 'subordinates' || can_delete_attendance === 'subordinates') ? 'subordinates' : 'none'
            ),
            active: active !== undefined ? active : true
        });

        await logActivity({
            admin_id: req.userId,
            action: 'CREATE',
            entity: 'Role',
            entity_id: role.id,
            description: `Created role: ${role.display_name} (${role.name})`,
            new_values: { name: role.name, display_name: role.display_name, hierarchy_level: role.hierarchy_level },
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(201).json({
            message: "Role created successfully",
            role
        });
    } catch (error) {
        console.error('Error creating role:', error);
        res.status(500).json({
            message: "Error creating role",
            error: error.message
        });
    }
};

// Update role
exports.update = async (req, res) => {
    try {
        const id = req.params.id;
        const {
            name,
            display_name,
            description,
            hierarchy_level,
            can_approve_leave,
            can_approve_onduty,
            can_approve_timeoff,
            can_manage_users,
            can_view_users,
            can_view_change_history,
            can_manage_leave_types,
            can_manage_holidays,
            can_view_reports,
            can_manage_active_onduty,
            can_manage_schedule,
            can_view_activities,
            can_access_webapp,
            can_view_dashboard,
            can_manage_roles,
            can_manage_service_accounts,
            can_manage_modules,
            can_manage_crons,
            can_manage_app_distribution,
            can_manage_email_settings,
            can_manage_onboarding,
            can_manage_manual_attendance,
            can_view_birthdays,
            can_view_anniversaries,
            can_manage_system_settings,
            can_access_attendance_portal,
            can_view_attendance_report,
            can_manage_attendance,
            can_edit_attendance,
            can_delete_attendance,
            active
        } = req.body;

        const role = await Role.findByPk(id);

        if (!role) {
            return res.status(404).json({ message: "Role not found" });
        }

        // Hierarchy check: prevent self-privilege escalation
        // Fetch the caller's role to check their hierarchy level
        const currentUser = await User.findByPk(req.userId);
        const callerRole = currentUser?.role ? await Role.findByPk(currentUser.role) : null;

        // Only Super Admin (level 0) can modify any role
        // Other role managers cannot modify roles with equal or higher authority
        if (callerRole && callerRole.hierarchy_level > 0) {
            // Block modification of roles with equal or higher authority (same or lower hierarchy_level number)
            if (role.hierarchy_level <= callerRole.hierarchy_level) {
                return res.status(403).json({
                    message: "You don't have permission to modify a role with equal or higher authority."
                });
            }

            // If updating hierarchy_level, ensure it's not being set to equal or higher authority
            if (hierarchy_level !== undefined && hierarchy_level <= callerRole.hierarchy_level) {
                return res.status(403).json({
                    message: `You cannot set a role's hierarchy level to ${hierarchy_level}. You can only assign levels greater than your own (${callerRole.hierarchy_level}).`
                });
            }
        }

        // Check if new name conflicts with existing role
        if (name && name !== role.name) {
            const existingRole = await Role.findOne({
                where: {
                    name,
                    id: { [Op.ne]: id }
                }
            });
            if (existingRole) {
                return res.status(400).json({
                    message: "Role name already exists"
                });
            }
        }

        await role.update({
            name: name || role.name,
            display_name: display_name || role.display_name,
            description: description !== undefined ? description : role.description,
            hierarchy_level: hierarchy_level !== undefined ? hierarchy_level : role.hierarchy_level,
            can_approve_leave: can_approve_leave !== undefined ? can_approve_leave : role.can_approve_leave,
            can_approve_onduty: can_approve_onduty !== undefined ? can_approve_onduty : role.can_approve_onduty,
            can_approve_timeoff: can_approve_timeoff !== undefined ? can_approve_timeoff : role.can_approve_timeoff,
            can_manage_users: can_manage_users !== undefined ? can_manage_users : role.can_manage_users,
            can_view_users: can_view_users !== undefined ? can_view_users : role.can_view_users,
            can_view_change_history: can_view_change_history !== undefined ? can_view_change_history : role.can_view_change_history,
            can_manage_leave_types: can_manage_leave_types !== undefined ? can_manage_leave_types : role.can_manage_leave_types,
            can_manage_holidays: can_manage_holidays !== undefined ? can_manage_holidays : role.can_manage_holidays,
            can_view_reports: can_view_reports !== undefined ? can_view_reports : role.can_view_reports,
            can_manage_active_onduty: can_manage_active_onduty !== undefined ? can_manage_active_onduty : role.can_manage_active_onduty,
            can_manage_schedule: can_manage_schedule !== undefined ? can_manage_schedule : role.can_manage_schedule,
            can_view_activities: can_view_activities !== undefined ? can_view_activities : role.can_view_activities,
            can_access_webapp: can_access_webapp !== undefined ? can_access_webapp : role.can_access_webapp,
            can_view_dashboard: can_view_dashboard !== undefined ? can_view_dashboard : role.can_view_dashboard,
            can_manage_roles: can_manage_roles !== undefined ? can_manage_roles : role.can_manage_roles,
            can_manage_service_accounts: can_manage_service_accounts !== undefined ? can_manage_service_accounts : role.can_manage_service_accounts,
            can_manage_modules: can_manage_modules !== undefined ? can_manage_modules : role.can_manage_modules,
            can_manage_crons: can_manage_crons !== undefined ? can_manage_crons : role.can_manage_crons,
            can_manage_app_distribution: can_manage_app_distribution !== undefined ? can_manage_app_distribution : role.can_manage_app_distribution,
            can_manage_email_settings: can_manage_email_settings !== undefined ? can_manage_email_settings : role.can_manage_email_settings,
            can_manage_onboarding: (role.name === 'manager' || role.name === 'employee' || name === 'manager' || name === 'employee') ? false : (can_manage_onboarding !== undefined ? can_manage_onboarding : role.can_manage_onboarding),
            can_manage_manual_attendance: can_manage_manual_attendance !== undefined ? can_manage_manual_attendance : role.can_manage_manual_attendance,
            can_view_birthdays: can_view_birthdays !== undefined ? can_view_birthdays : role.can_view_birthdays,
            can_view_anniversaries: can_view_anniversaries !== undefined ? can_view_anniversaries : role.can_view_anniversaries,
            can_manage_system_settings: can_manage_system_settings !== undefined ? can_manage_system_settings : role.can_manage_system_settings,
            can_access_attendance_portal: can_access_attendance_portal !== undefined ? can_access_attendance_portal : role.can_access_attendance_portal,
            can_view_attendance_report: can_view_attendance_report !== undefined ? can_view_attendance_report : role.can_view_attendance_report,
            can_edit_attendance: can_edit_attendance !== undefined ? can_edit_attendance : role.can_edit_attendance,
            can_delete_attendance: can_delete_attendance !== undefined ? can_delete_attendance : role.can_delete_attendance,
            can_manage_attendance: (
                (can_edit_attendance === 'all' || can_delete_attendance === 'all' || (!can_edit_attendance && !can_delete_attendance && role.can_manage_attendance === 'all')) ? 'all' :
                (can_edit_attendance === 'subordinates' || can_delete_attendance === 'subordinates' || (!can_edit_attendance && !can_delete_attendance && role.can_manage_attendance === 'subordinates')) ? 'subordinates' : 'none'
            ),
            active: active !== undefined ? active : role.active
        });

        await logActivity({
            admin_id: req.userId,
            action: 'UPDATE',
            entity: 'Role',
            entity_id: role.id,
            description: `Updated role: ${role.display_name} (${role.name})`,
            new_values: { name: role.name, display_name: role.display_name, hierarchy_level: role.hierarchy_level },
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.json({
            message: "Role updated successfully",
            role
        });
    } catch (error) {
        console.error('Error updating role:', error);
        res.status(500).json({
            message: "Error updating role",
            error: error.message
        });
    }
};

// Delete role
exports.delete = async (req, res) => {
    try {
        const id = req.params.id;

        // Check if role exists
        const role = await Role.findByPk(id);
        if (!role) {
            return res.status(404).json({ message: "Role not found" });
        }

        // Check if any users are assigned to this role
        const usersWithRole = await User.count({ where: { role: id } });
        if (usersWithRole > 0) {
            return res.status(400).json({
                message: `Cannot delete role. ${usersWithRole} user(s) are assigned to this role.`,
                users_count: usersWithRole
            });
        }

        await role.destroy();

        await logActivity({
            admin_id: req.userId,
            action: 'DELETE',
            entity: 'Role',
            entity_id: id,
            description: `Deleted role: ${role.display_name} (${role.name})`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.json({
            message: "Role deleted successfully"
        });
    } catch (error) {
        console.error('Error deleting role:', error);
        res.status(500).json({
            message: "Error deleting role",
            error: error.message
        });
    }
};

// Update hierarchy levels (bulk update for reordering)
exports.updateHierarchy = async (req, res) => {
    try {
        const { roles } = req.body; // Array of { id, hierarchy_level }

        if (!roles || !Array.isArray(roles)) {
            return res.status(400).json({
                message: "Invalid request. Expected array of roles with id and hierarchy_level"
            });
        }

        // Update each role's hierarchy level
        await Promise.all(
            roles.map(async (roleData) => {
                const role = await Role.findByPk(roleData.id);
                if (role) {
                    await role.update({ hierarchy_level: roleData.hierarchy_level });
                }
            })
        );

        await logActivity({
            admin_id: req.userId,
            action: 'UPDATE',
            entity: 'Role',
            description: `Reordered role hierarchy levels (${roles.length} roles)`,
            new_values: { reordered_roles: roles },
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.json({
            message: "Hierarchy updated successfully"
        });
    } catch (error) {
        console.error('Error updating hierarchy:', error);
        res.status(500).json({
            message: "Error updating hierarchy",
            error: error.message
        });
    }
};

// Get role statistics (count of users per role)
exports.getStatistics = async (req, res) => {
    try {
        const roles = await Role.findAll({
            attributes: [
                'id',
                'name',
                'display_name',
                'hierarchy_level',
                [db.sequelize.fn('COUNT', db.sequelize.col('users.staffid')), 'user_count']
            ],
            include: [{
                model: User,
                attributes: [],
                required: false
            }],
            group: ['roles.id'],
            order: [['hierarchy_level', 'ASC']]
        });

        res.json(roles);
    } catch (error) {
        console.error('Error fetching role statistics:', error);
        res.status(500).json({
            message: "Error fetching role statistics",
            error: error.message
        });
    }
};
