const db = require("../models");
const { wrap } = require("./email_layout");

const EmailTemplate = db.email_templates;

const TIMEOFF_TEMPLATES = [
    {
        slug: "timeoff_applied",
        name: "Time-Off Application (Manager Notification)",
        subject: "New Time-Off Request from {{user_name}}",
        variables_hint: "user_name, date, start_time, end_time, reason",
        is_active: true,
        cc_manager: false,
        body: wrap(`
            <h2 style="margin: 0 0 16px; color: #1e293b; font-size: 20px;">New Time-Off Request</h2>
            <p style="margin: 0 0 16px; font-size: 15px; color: #374151;">
                Hello,
            </p>
            <p style="margin: 0 0 20px; font-size: 15px; color: #374151;">
                <strong>{{user_name}}</strong> has submitted a new time-off request for your review.
            </p>
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #0d9488; border-radius: 6px; padding: 16px 20px; margin: 0 0 24px;">
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Employee:</strong> {{user_name}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Date:</strong> {{date}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Time:</strong> {{start_time}} to {{end_time}}</p>
                <p style="margin: 0; font-size: 14px; color: #1f2937;"><strong>Reason:</strong> {{reason}}</p>
            </div>
            <p style="margin: 0; font-size: 14px; color: #6b7280;">
                Please log in to WorkPulse to approve or reject this request.
            </p>
        `)
    },
    {
        slug: "timeoff_applied_confirmation",
        name: "Time-Off Application Confirmation (Employee)",
        subject: "Time-Off Request Submitted - {{date}}",
        variables_hint: "user_name, date, start_time, end_time, reason",
        is_active: true,
        cc_manager: true,
        body: wrap(`
            <h2 style="margin: 0 0 16px; color: #1e293b; font-size: 20px;">Time-Off Request Received</h2>
            <p style="margin: 0 0 16px; font-size: 15px; color: #374151;">
                Hi <strong>{{user_name}}</strong>,
            </p>
            <p style="margin: 0 0 20px; font-size: 15px; color: #374151;">
                Your time-off request has been successfully submitted and is pending approval from your manager.
            </p>
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #3b82f6; border-radius: 6px; padding: 16px 20px; margin: 0 0 24px;">
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Date:</strong> {{date}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Time:</strong> {{start_time}} to {{end_time}}</p>
                <p style="margin: 0; font-size: 14px; color: #1f2937;"><strong>Reason:</strong> {{reason}}</p>
            </div>
            <p style="margin: 0; font-size: 14px; color: #6b7280;">
                You will receive another email once your request has been reviewed.
            </p>
        `)
    },
    {
        slug: "timeoff_approved",
        name: "Time-Off Approved",
        subject: "Time-Off Request Approved - {{date}}",
        variables_hint: "user_name, date, start_time, end_time, reason",
        is_active: true,
        cc_manager: true,
        body: wrap(`
            <h2 style="margin: 0 0 16px; color: #059669; font-size: 20px;">Time-Off Request Approved</h2>
            <p style="margin: 0 0 16px; font-size: 15px; color: #374151;">
                Hi <strong>{{user_name}}</strong>,
            </p>
            <p style="margin: 0 0 20px; font-size: 15px; color: #374151;">
                Good news! Your time-off request has been <strong style="color: #059669;">approved</strong>.
            </p>
            <div style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-left: 4px solid #10b981; border-radius: 6px; padding: 16px 20px; margin: 0 0 24px;">
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Date:</strong> {{date}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Time:</strong> {{start_time}} to {{end_time}}</p>
                <p style="margin: 0; font-size: 14px; color: #1f2937;"><strong>Reason:</strong> {{reason}}</p>
            </div>
            <p style="margin: 0; font-size: 14px; color: #6b7280;">
                You can view the updated status anytime in WorkPulse.
            </p>
        `)
    },
    {
        slug: "timeoff_rejected",
        name: "Time-Off Rejected",
        subject: "Time-Off Request Rejected - {{date}}",
        variables_hint: "user_name, date, start_time, end_time, reason, rejection_reason",
        is_active: true,
        cc_manager: true,
        body: wrap(`
            <h2 style="margin: 0 0 16px; color: #dc2626; font-size: 20px;">Time-Off Request Rejected</h2>
            <p style="margin: 0 0 16px; font-size: 15px; color: #374151;">
                Hi <strong>{{user_name}}</strong>,
            </p>
            <p style="margin: 0 0 20px; font-size: 15px; color: #374151;">
                Your time-off request has been <strong style="color: #dc2626;">rejected</strong>.
            </p>
            <div style="background-color: #fef2f2; border: 1px solid #fecaca; border-left: 4px solid #ef4444; border-radius: 6px; padding: 16px 20px; margin: 0 0 24px;">
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Date:</strong> {{date}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Time:</strong> {{start_time}} to {{end_time}}</p>
                <p style="margin: 0 0 8px; font-size: 14px; color: #1f2937;"><strong>Reason:</strong> {{reason}}</p>
                <p style="margin: 0; font-size: 14px; color: #991b1b;"><strong>Rejection Reason:</strong> {{rejection_reason}}</p>
            </div>
            <p style="margin: 0; font-size: 14px; color: #6b7280;">
                Please reach out to your manager if you have any questions.
            </p>
        `)
    }
];

async function seedTimeOffTemplates(options = {}) {
    const { force = false } = options;

    for (const t of TIMEOFF_TEMPLATES) {
        const [template, created] = await EmailTemplate.findOrCreate({
            where: { slug: t.slug },
            defaults: t
        });

        if (created) {
            console.log(`Created email template: ${t.slug}`);
        } else if (force) {
            await template.update(t);
            console.log(`Reset email template to the default design: ${t.slug}`);
        } else {
            console.log(`Email template already exists, skipping update: ${t.slug}`);
        }
    }
}

module.exports = seedTimeOffTemplates;
module.exports.TIMEOFF_TEMPLATES = TIMEOFF_TEMPLATES;
