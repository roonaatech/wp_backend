'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        // 1. Add can_manage_crons global permission to roles (default FALSE for ALL roles)
        const roleCols = await queryInterface.describeTable('roles');
        if (!roleCols.can_manage_crons) {
            await queryInterface.addColumn('roles', 'can_manage_crons', {
                type: Sequelize.BOOLEAN,
                allowNull: false,
                defaultValue: false,
                comment: 'Can manage cron job schedules and view cron audit logs'
            });
        }

        // 2. Create cron_job_logs table (one row per cron execution)
        const tables = await queryInterface.showAllTables();
        const tableNames = tables.map(t => (typeof t === 'string' ? t : Object.values(t)[0]));

        if (!tableNames.includes('cron_job_logs')) {
            await queryInterface.createTable('cron_job_logs', {
                id: {
                    type: Sequelize.INTEGER,
                    primaryKey: true,
                    autoIncrement: true,
                    allowNull: false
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
                },
                createdAt: {
                    type: Sequelize.DATE,
                    allowNull: false,
                    defaultValue: Sequelize.literal('CURRENT_TIMESTAMP')
                },
                updatedAt: {
                    type: Sequelize.DATE,
                    allowNull: false,
                    defaultValue: Sequelize.literal('CURRENT_TIMESTAMP')
                }
            });
            await queryInterface.addIndex('cron_job_logs', ['cron_name', 'started_at'], {
                name: 'idx_cron_job_logs_name_started'
            });
        }

        // 3. Create cron_job_log_entries table (per-active-user sent / not sent details)
        if (!tableNames.includes('cron_job_log_entries')) {
            await queryInterface.createTable('cron_job_log_entries', {
                id: {
                    type: Sequelize.INTEGER,
                    primaryKey: true,
                    autoIncrement: true,
                    allowNull: false
                },
                cron_log_id: {
                    type: Sequelize.INTEGER,
                    allowNull: false,
                    references: {
                        model: 'cron_job_logs',
                        key: 'id'
                    },
                    onUpdate: 'CASCADE',
                    onDelete: 'CASCADE'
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
                },
                createdAt: {
                    type: Sequelize.DATE,
                    allowNull: false,
                    defaultValue: Sequelize.literal('CURRENT_TIMESTAMP')
                },
                updatedAt: {
                    type: Sequelize.DATE,
                    allowNull: false,
                    defaultValue: Sequelize.literal('CURRENT_TIMESTAMP')
                }
            });
            await queryInterface.addIndex('cron_job_log_entries', ['cron_log_id', 'status'], {
                name: 'idx_cron_job_log_entries_log_status'
            });
        }
    },

    async down(queryInterface) {
        const tables = await queryInterface.showAllTables();
        const tableNames = tables.map(t => (typeof t === 'string' ? t : Object.values(t)[0]));
        if (tableNames.includes('cron_job_log_entries')) {
            await queryInterface.dropTable('cron_job_log_entries');
        }
        if (tableNames.includes('cron_job_logs')) {
            await queryInterface.dropTable('cron_job_logs');
        }
        const roleCols = await queryInterface.describeTable('roles');
        if (roleCols.can_manage_crons) {
            await queryInterface.removeColumn('roles', 'can_manage_crons');
        }
    }
};
