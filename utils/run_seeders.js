const seedTemplates = require("./seed_templates");
const seedBirthdayTemplates = require("./seed_birthday_template");
const seedAnniversaryTemplates = require("./seed_anniversary_template");
const seedTimeOffTemplates = require("./seed_timeoff_templates");
const seedNewYearTemplate = require("./seed_new_year_template");
const seedManagerChangeTemplates = require("./seed_manager_change_templates");
const seedRoles = require("./seed_roles");
const seedLeaveTypes = require("./seed_leave_types");
const seedSettings = require("./seed_settings");

async function run() {
    try {
        console.log("Starting Seeding Process...");

        console.log("\n--- Seeding Roles ---");
        await seedRoles();

        console.log("\n--- Seeding Leave Types ---");
        await seedLeaveTypes();

        console.log("\n--- Seeding Email Templates ---");
        await seedTemplates();
        await seedBirthdayTemplates();
        await seedAnniversaryTemplates();
        await seedTimeOffTemplates();
        await seedNewYearTemplate();
        await seedManagerChangeTemplates();

        console.log("\n--- Seeding Settings ---");
        await seedSettings();

        console.log("\n✅ Seeding completed successfully!");
        process.exit(0);
    } catch (error) {
        console.error("\n❌ Seeding failed:", error);
        process.exit(1);
    }
}

run();
