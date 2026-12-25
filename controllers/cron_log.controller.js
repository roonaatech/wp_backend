const db = require('../models');
const { Op } = require('sequelize');

const CronJobLog = db.cron_job_logs;
const CronJobLogEntry = db.cron_job_log_entries;
const Setting = db.settings;

const CRON_DEFINITIONS = [
    {
        cron_name: 'pending_request_reminder',
        label: 'Pending Request Reminders',
        description: 'Sends daily automated email reminders to managers for overdue pending Leave, Time-Off, and On-Duty requests.',
        schedule_key: 'pending_request_reminder_schedule',
        default_schedule: '0 8 * * *',
        enabled_key: 'enable_pending_request_reminders'
    },
    {
        cron_name: 'birthday_notifications',
        label: 'Birthday Notifications & Wishes',
        description: 'Sends daily birthday wish emails to celebrants and a summary digest to configured roles.',
        schedule_key: 'birthday_notification_schedule',
        default_schedule: '0 8 * * *',
        enabled_key: 'enable_birthday_notifications'
    },
    {
        cron_name: 'anniversary_notifications',
        label: 'Work Anniversary Notifications & Wishes',
        description: 'Sends daily work anniversary wish emails to celebrants and a summary digest to configured roles.',
        schedule_key: 'anniversary_notification_schedule',
        default_schedule: '0 8 * * *',
        enabled_key: 'enable_anniversary_notifications'
    },
    {
        cron_name: 'annual_year_rollover',
        label: 'Annual Year Rollover & New Year Wishes',
        description: 'Runs at midnight on Jan 1 every year to reset active staff leave quotas (CL: 6, SL: 6, no carry-forward) and send Happy New Year wishes.',
        schedule_key: null,
        default_schedule: '0 0 1 1 *',
        enabled_key: null
    }
];

exports.getCronStatus = async (req, res) => {
    try {
        const settingRows = await Setting.findAll({ raw: true });
        const settingsMap = {};
        settingRows.forEach(s => { settingsMap[s.key] = s.value; });

        const activeStaffCount = await db.user.count({ where: { active: 1 } });

        const crons = [];
        for (const def of CRON_DEFINITIONS) {
            const latestLog = await CronJobLog.findOne({
                where: { cron_name: def.cron_name },
                order: [['started_at', 'DESC']],
                raw: true
            });
            crons.push({
                ...def,
                schedule: def.schedule_key ? (settingsMap[def.schedule_key] || def.default_schedule) : def.default_schedule,
                enabled: def.enabled_key ? (settingsMap[def.enabled_key] !== 'false') : true,
                last_run_year: def.cron_name === 'annual_year_rollover' ? (settingsMap.last_year_rollover_year || '') : null,
                latest_log: latestLog || null
            });
        }

        res.status(200).send({
            timezone: settingsMap.application_timezone || 'America/Chicago',
            active_staff_count: activeStaffCount,
            crons
        });
    } catch (error) {
        console.error('Error fetching cron status:', error);
        res.status(500).send({ message: 'Failed to load cron status.', error: error.message });
    }
};

exports.getCronLogs = async (req, res) => {
    try {
        const { cron_name, status, page = 1, limit = 25 } = req.query;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
        const offset = (pageNum - 1) * pageSize;

        const where = {};
        if (cron_name && cron_name !== 'all') where.cron_name = cron_name;
        if (status && status !== 'all') where.status = status;

        const { count, rows } = await CronJobLog.findAndCountAll({
            where,
            order: [['started_at', 'DESC']],
            limit: pageSize,
            offset
        });

        res.status(200).send({
            logs: rows,
            pagination: {
                total: count,
                page: pageNum,
                limit: pageSize,
                totalPages: Math.ceil(count / pageSize) || 1
            }
        });
    } catch (error) {
        console.error('Error fetching cron logs:', error);
        res.status(500).send({ message: 'Failed to load cron audit logs.', error: error.message });
    }
};

exports.getCronLogDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, search } = req.query;

        const log = await CronJobLog.findByPk(id);
        if (!log) {
            return res.status(404).send({ message: 'Cron log not found.' });
        }

        const entryWhere = { cron_log_id: log.id };
        if (status && status !== 'all') {
            entryWhere.status = status;
        }
        if (search && search.trim()) {
            const q = `%${search.trim()}%`;
            entryWhere[Op.or] = [
                { user_name: { [Op.like]: q } },
                { email: { [Op.like]: q } },
                { details: { [Op.like]: q } }
            ];
        }

        const entries = await CronJobLogEntry.findAll({
            where: entryWhere,
            order: [['status', 'ASC'], ['user_name', 'ASC']]
        });

        res.status(200).send({
            log,
            entries
        });
    } catch (error) {
        console.error('Error fetching cron log details:', error);
        res.status(500).send({ message: 'Failed to load cron log details.', error: error.message });
    }
};
