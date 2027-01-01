const db = require("../models");
const { wrap } = require("./email_layout");
const emailService = require("./email.service");
const timezoneUtil = require("./timezone.util");

const EmailTemplate = db.email_templates;

const MANAGER_CHANGED_EMPLOYEE_SLUG = "manager_changed_employee";
const MANAGER_CHANGED_NEW_MANAGER_SLUG = "manager_changed_new_manager";

const MANAGER_CHANGE_TEMPLATES = [
    {
        slug: MANAGER_CHANGED_EMPLOYEE_SLUG,
        name: "Reporting Manager Changed (Employee)",
        subject: "Update: Your Reporting Manager Has Been Changed",
        variables_hint: "employee_name, previous_manager_name, new_manager_name, changed_by, effective_date",
        is_active: true,
        cc_manager: false,
        body: wrap(`
            <h2 style="margin: 0 0 16px; color: #1e293b; font-size: 20px;">Reporting Manager Updated</h2>
            <p style="margin: 0 0 16px; font-size: 15px; color: #374151;">
                Hi <strong>{{employee_name}}</strong>,
            </p>
            <p style="margin: 0 0 20px; font-size: 15px; color: #374151;">
                Your reporting manager in WorkPulse has been updated. Going forward, your leave, time-off, on-duty, and attendance approvals will be routed to your new reporting manager.
            </p>
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #4f46e5; border-radius: 6px; padding: 16px 20px; margin: 0 0 24px;">
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Previous Manager:</strong> {{previous_manager_name}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>New Reporting Manager:</strong> {{new_manager_name}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Effective Date:</strong> {{effective_date}}</p>
                <p style="margin: 0; font-size: 14px; color: #1f2937;"><strong>Updated By:</strong> {{changed_by}}</p>
            </div>
            <p style="margin: 0; font-size: 14px; color: #6b7280;">
                If you have any questions regarding this change, please contact HR.
            </p>
        `)
    },
    {
        slug: MANAGER_CHANGED_NEW_MANAGER_SLUG,
        name: "Reporting Manager Changed (New Manager)",
        subject: "New Team Member Assigned: {{employee_name}}",
        variables_hint: "new_manager_name, employee_name, employee_email, previous_manager_name, changed_by, effective_date",
        is_active: true,
        cc_manager: false,
        body: wrap(`
            <h2 style="margin: 0 0 16px; color: #1e293b; font-size: 20px;">New Team Member Assigned</h2>
            <p style="margin: 0 0 16px; font-size: 15px; color: #374151;">
                Hi <strong>{{new_manager_name}}</strong>,
            </p>
            <p style="margin: 0 0 20px; font-size: 15px; color: #374151;">
                <strong>{{employee_name}}</strong> has been assigned to report to you in WorkPulse. You will now receive and manage their leave, time-off, on-duty, and attendance approvals.
            </p>
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #0d9488; border-radius: 6px; padding: 16px 20px; margin: 0 0 24px;">
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Employee:</strong> {{employee_name}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Employee Email:</strong> {{employee_email}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Previous Manager:</strong> {{previous_manager_name}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Effective Date:</strong> {{effective_date}}</p>
                <p style="margin: 0; font-size: 14px; color: #1f2937;"><strong>Updated By:</strong> {{changed_by}}</p>
            </div>
            <p style="margin: 0; font-size: 14px; color: #6b7280;">
                Please log in to WorkPulse to view your updated team structure.
            </p>
        `)
    }
];

async function seedManagerChangeTemplates(options = {}) {
    const { force = false } = options;

    for (const t of MANAGER_CHANGE_TEMPLATES) {
        const [template, created] = await EmailTemplate.findOrCreate({
            where: { slug: t.slug },
            defaults: t
        });

        if (created) {
            console.log(`Created email template: ${t.slug}`);
        } else if (force) {
            await template.update(t);
            console.log(`Updated email template: ${t.slug}`);
        } else {
            console.log(`Email template already exists (skipped): ${t.slug}`);
        }
    }
}

/**
 * Notify both the employee and their new manager when approving_manager_id changes.
 * Safe and non-blocking: errors are logged and never thrown to callers.
 */
async function notifyManagerChange({ employee, oldManagerId, newManagerId, changedByUserId }) {
    try {
        const oldId = oldManagerId ? parseInt(oldManagerId, 10) : null;
        const newId = newManagerId ? parseInt(newManagerId, 10) : null;

        if (!employee || !newId || oldId === newId) return;

        const Staff = db.user;
        const [oldManager, newManager, actor] = await Promise.all([
            oldId ? Staff.findByPk(oldId, { attributes: ['staffid', 'firstname', 'lastname', 'email'] }) : null,
            Staff.findByPk(newId, { attributes: ['staffid', 'firstname', 'lastname', 'email'] }),
            changedByUserId ? Staff.findByPk(changedByUserId, { attributes: ['staffid', 'firstname', 'lastname'] }) : null
        ]);

        if (!newManager) return;

        const formatName = (u, fallback = 'Not Assigned') =>
            u ? ([u.firstname, u.lastname].filter(Boolean).join(' ').trim() || fallback) : fallback;

        const employeeName = formatName(employee, 'Employee');
        const previousManagerName = formatName(oldManager, 'None');
        const newManagerName = formatName(newManager, 'Manager');
        const changedBy = formatName(actor, 'Administrator');

        const { timezone, dateFormat } = await timezoneUtil.getAppSettings();
        const effectiveDate = timezoneUtil.formatDateOnly(new Date(), timezone, dateFormat);

        const variables = {
            employee_name: employeeName,
            employee_email: employee.email || '—',
            previous_manager_name: previousManagerName,
            new_manager_name: newManagerName,
            changed_by: changedBy,
            effective_date: effectiveDate
        };

        if (employee.email) {
            await emailService.sendTemplateEmail(employee.email, MANAGER_CHANGED_EMPLOYEE_SLUG, variables);
        }
        if (newManager.email && newManager.email.toLowerCase() !== (employee.email || '').toLowerCase()) {
            await emailService.sendTemplateEmail(newManager.email, MANAGER_CHANGED_NEW_MANAGER_SLUG, variables);
        }
    } catch (err) {
        console.error("[ManagerChangeEmail] Failed to send manager change notification:", err.message);
    }
}

module.exports = seedManagerChangeTemplates;
module.exports.notifyManagerChange = notifyManagerChange;
module.exports.MANAGER_CHANGED_EMPLOYEE_SLUG = MANAGER_CHANGED_EMPLOYEE_SLUG;
module.exports.MANAGER_CHANGED_NEW_MANAGER_SLUG = MANAGER_CHANGED_NEW_MANAGER_SLUG;
