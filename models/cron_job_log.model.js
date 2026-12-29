module.exports = (sequelize, Sequelize) => {
    const CronJobLog = sequelize.define("cron_job_logs", {
        id: {
            type: Sequelize.INTEGER,
            primaryKey: true,
            autoIncrement: true
        },
        cron_name: {
            type: Sequelize.STRING(64),
            allowNull: false
        },
        cron_label: {
            type: Sequelize.STRING(128),
            allowNull: false
        },
        trigger_type: {
            type: Sequelize.ENUM('scheduled', 'manual'),
            allowNull: false,
            defaultValue: 'scheduled'
        },
        status: {
            type: Sequelize.ENUM('running', 'success', 'partial', 'skipped', 'failed'),
            allowNull: false,
            defaultValue: 'running'
        },
        started_at: {
            type: Sequelize.DATE,
            allowNull: false
        },
        completed_at: {
            type: Sequelize.DATE,
            allowNull: true
        },
        duration_ms: {
            type: Sequelize.INTEGER,
            allowNull: true
        },
        total_users: {
            type: Sequelize.INTEGER,
            allowNull: false,
            defaultValue: 0
        },
        sent_count: {
            type: Sequelize.INTEGER,
            allowNull: false,
            defaultValue: 0
        },
        failed_count: {
            type: Sequelize.INTEGER,
            allowNull: false,
            defaultValue: 0
        },
        skipped_count: {
            type: Sequelize.INTEGER,
            allowNull: false,
            defaultValue: 0
        },
        summary: {
            type: Sequelize.TEXT,
            allowNull: true
        },
        metadata: {
            type: Sequelize.JSON,
            allowNull: true
        },
        error_message: {
            type: Sequelize.TEXT,
            allowNull: true
        }
    }, {
        tableName: 'cron_job_logs',
        timestamps: true
    });

    return CronJobLog;
};
