const db = require("../models");

const EmailTemplate = db.email_templates;

const NEW_YEAR_SLUG = "new_year_rollover";

// Festive New Year palette (email-safe tables + inline styles + solid fallbacks)
const INDIGO = "#1e1b4b";
const VIOLET = "#6d28d9";
const BLUE = "#2563eb";
const TEAL = "#0d9488";
const EMERALD = "#059669";
const GOLD = "#f59e0b";

const newYearWishBody = `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f1f5f9; padding: 24px 12px; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;">
    <tr>
        <td align="center">
            <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width: 600px; width: 100%; background-color: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 12px 28px rgba(30, 27, 75, 0.14);">

                <!-- Festive Gradient Header -->
                <tr>
                    <td align="center" style="background-color: ${INDIGO}; background-image: linear-gradient(135deg, ${INDIGO} 0%, ${VIOLET} 55%, ${BLUE} 100%); padding: 44px 28px 36px;">
                        <div style="font-size: 24px; letter-spacing: 8px; line-height: 1;">&#10024; &#127881; &#127878; &#127882; &#10024;</div>
                        <h1 style="margin: 18px 0 8px; color: #ffffff; font-size: 34px; font-weight: bold; letter-spacing: 2px; text-transform: uppercase;">Happy New Year</h1>
                        <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin: 12px auto 0;">
                            <tr>
                                <td style="background-color: ${GOLD}; border-radius: 999px; padding: 7px 26px; color: ${INDIGO}; font-size: 22px; font-weight: bold; letter-spacing: 3px;">
                                    {{year}}
                                </td>
                            </tr>
                        </table>
                        <p style="margin: 16px 0 0; color: #e0e7ff; font-size: 14px; letter-spacing: 1px;">
                            New beginnings &bull; Fresh possibilities &bull; Brighter horizons
                        </p>
                    </td>
                </tr>

                <!-- Accent Stripe -->
                <tr>
                    <td style="font-size: 0; line-height: 0;">
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                            <tr>
                                <td width="25%" height="6" style="background-color: ${GOLD}; font-size: 0; line-height: 0;">&nbsp;</td>
                                <td width="25%" height="6" style="background-color: ${TEAL}; font-size: 0; line-height: 0;">&nbsp;</td>
                                <td width="25%" height="6" style="background-color: ${VIOLET}; font-size: 0; line-height: 0;">&nbsp;</td>
                                <td width="25%" height="6" style="background-color: ${EMERALD}; font-size: 0; line-height: 0;">&nbsp;</td>
                            </tr>
                        </table>
                    </td>
                </tr>

                <!-- Main Content -->
                <tr>
                    <td style="padding: 34px 36px 24px;">
                        <p style="margin: 0 0 14px; color: #1e293b; font-size: 16px; line-height: 1.6;">
                            Dear <strong>{{employee_name}}</strong>,
                        </p>
                        <p style="margin: 0 0 16px; color: #334155; font-size: 15px; line-height: 1.75;">
                            As we welcome <strong>{{year}}</strong>, we want to take a heartfelt moment to thank you for your dedication, energy, and teamwork throughout the past year. Every milestone we achieved was possible because of people like you.
                        </p>
                        <p style="margin: 0 0 22px; color: #334155; font-size: 15px; line-height: 1.75;">
                            A new year brings a clean slate and exciting opportunities to learn, grow, and create something truly meaningful together. We are grateful to have you on this journey with us and look forward to all the great things we will accomplish in <strong>{{year}}</strong>.
                        </p>

                        <!-- Inspirational Quote Box -->
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 24px;">
                            <tr>
                                <td style="background-color: #fffbeb; border-left: 5px solid ${GOLD}; border-radius: 10px; padding: 18px 22px; color: #92400e; font-size: 15px; font-style: italic; line-height: 1.65;">
                                    &#127775; &ldquo;May <strong>{{year}}</strong> fill your days with good health, laughter, inspiring adventures, and proud moments &mdash; both at work and with the people you love most.&rdquo;
                                </td>
                            </tr>
                        </table>

                        <!-- Four Wishes Pillars -->
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 22px;">
                            <tr>
                                <td align="center" width="23%" style="background-color: #ecfdf5; border-radius: 10px; padding: 14px 6px;">
                                    <div style="font-size: 24px; line-height: 1;">&#128170;</div>
                                    <div style="color: ${EMERALD}; font-size: 11px; font-weight: bold; letter-spacing: 0.8px; text-transform: uppercase; padding-top: 6px;">Health</div>
                                </td>
                                <td width="2.6%">&nbsp;</td>
                                <td align="center" width="23%" style="background-color: #fdf2f8; border-radius: 10px; padding: 14px 6px;">
                                    <div style="font-size: 24px; line-height: 1;">&#128522;</div>
                                    <div style="color: #db2777; font-size: 11px; font-weight: bold; letter-spacing: 0.8px; text-transform: uppercase; padding-top: 6px;">Happiness</div>
                                </td>
                                <td width="2.6%">&nbsp;</td>
                                <td align="center" width="23%" style="background-color: #eff6ff; border-radius: 10px; padding: 14px 6px;">
                                    <div style="font-size: 24px; line-height: 1;">&#128640;</div>
                                    <div style="color: ${BLUE}; font-size: 11px; font-weight: bold; letter-spacing: 0.8px; text-transform: uppercase; padding-top: 6px;">Growth</div>
                                </td>
                                <td width="2.6%">&nbsp;</td>
                                <td align="center" width="23%" style="background-color: #fffbeb; border-radius: 10px; padding: 14px 6px;">
                                    <div style="font-size: 24px; line-height: 1;">&#127942;</div>
                                    <div style="color: #d97706; font-size: 11px; font-weight: bold; letter-spacing: 0.8px; text-transform: uppercase; padding-top: 6px;">Success</div>
                                </td>
                            </tr>
                        </table>

                        <p style="margin: 0; color: #334155; font-size: 15px; line-height: 1.7; text-align: center;">
                            Here&#39;s to a wonderful, joyful, and extraordinary <strong>{{year}}</strong> ahead! &#127881;
                        </p>
                    </td>
                </tr>

                <!-- Footer -->
                <tr>
                    <td align="center" style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 22px 30px;">
                        <p style="margin: 0 0 4px; color: #1e293b; font-size: 14px; font-weight: bold;">With warm wishes, Team WorkPulse &#10024;</p>
                        <p style="margin: 0; color: #94a3b8; font-size: 11px;">&copy; {{year}} WorkPulse. All rights reserved.</p>
                    </td>
                </tr>

            </table>
        </td>
    </tr>
</table>
`;

const NEW_YEAR_TEMPLATE = {
    slug: NEW_YEAR_SLUG,
    name: "Happy New Year Wishes",
    subject: "Happy New Year {{year}}! Warm Wishes from Team WorkPulse",
    variables_hint: "year, employee_name, first_name",
    is_active: true,
    cc_manager: false,
    body: newYearWishBody
};

async function seedNewYearTemplate(options = {}) {
    const { force = false } = options;

    const [template, created] = await EmailTemplate.findOrCreate({
        where: { slug: NEW_YEAR_TEMPLATE.slug },
        defaults: NEW_YEAR_TEMPLATE
    });

    if (created) {
        console.log(`Created email template: ${NEW_YEAR_TEMPLATE.slug}`);
    } else if (force) {
        await template.update(NEW_YEAR_TEMPLATE);
        console.log(`Updated email template: ${NEW_YEAR_TEMPLATE.slug}`);
    } else {
        console.log(`Email template already exists (skipped): ${NEW_YEAR_TEMPLATE.slug}`);
    }
}

module.exports = seedNewYearTemplate;
module.exports.NEW_YEAR_SLUG = NEW_YEAR_SLUG;
module.exports.newYearWishBody = newYearWishBody;
