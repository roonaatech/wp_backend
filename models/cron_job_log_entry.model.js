module.exports = (sequelize, Sequelize) => {
    const CronJobLogEntry = sequelize.define("cron_job_log_entries", {
        id: {
            type: Sequelize.INTEGER,
            primaryKey: true,
            autoIncrement: true
        },
        cron_log_id: {
            type: Sequelize.INTEGER,
            allowNull: false
        },
        staff_id: {
            type: Sequelize.INTEGER,
            allowNull: true
        },
        user_name: {
            type: Sequelize.STRING(150),
            allowNull: false
        },
        email: {
            type: Sequelize.STRING(255),
            allowNull: true
        },
        action_type: {
            type: Sequelize.STRING(64),
            allowNull: false
        },
        status: {
            type: Sequelize.ENUM('sent', 'not_sent', 'skipped', 'failed'),
            allowNull: false
        },
        details: {
            type: Sequelize.TEXT,
            allowNull: true
        }
    }, {
        tableName: 'cron_job_log_entries',
        timestamps: true
    });

    return CronJobLogEntry;
};
