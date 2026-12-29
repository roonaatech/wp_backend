const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '.env'), override: true });

process.on('uncaughtException', (err) => {
    console.error('Global Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('Global Unhandled Rejection:', reason);
});

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const swaggerUi = require('swagger-ui-express');
const swaggerSpec = require('./swagger');
const db = require('./models');

const app = express();
const PORT = process.env.PORT || 3000;
console.log("DB_HOST from env:", process.env.DB_HOST);

app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Serve static uploads folder (e.g. for employee signatures)
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Swagger UI
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    swaggerOptions: {
        persistAuthorization: true,
        displayOperationId: false,
        tryItOutEnabled: true,
        deepLinking: true
    }
}));

// Request Logger
app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
});

// Test route
app.get('/', (req, res) => {
    res.json({ message: 'Welcome to the WorkPulse API. Visit /api-docs for documentation.' });
});

// Routes
require('./routes/auth.routes')(app);
require('./routes/role.routes')(app);
require("./routes/leavetype.routes")(app);
require("./routes/holiday.routes")(app);
require('./routes/leave.routes')(app);
require('./routes/userleavetype.routes')(app);
require('./routes/onduty.routes')(app);
require('./routes/admin.routes')(app);
require('./routes/activity.routes')(app);
require('./routes/apk.routes')(app);
require('./routes/debug.routes')(app);
require('./routes/email.routes')(app);
require('./routes/setting.routes')(app);
require('./routes/cron_log.routes')(app);
require('./routes/timeoff.routes')(app);
require('./routes/onboarding.routes')(app);
require('./routes/attendance.routes')(app);
require('./routes/manual_attendance.routes')(app);


const startServer = () => {
    // Only run background services if not in test mode
    if (process.env.NODE_ENV !== 'test') {
        // Seed Email Templates
        require('./utils/seed_templates')();

        // Start Cron Jobs
        require('./utils/cron').startCronJobs();

        app.listen(PORT, '0.0.0.0', () => {
            console.log(`Server is running on port ${PORT} at 0.0.0.0.`);
            console.log(`API Documentation available at http://localhost:${PORT}/api-docs`);
            // Keep process alive check
            setInterval(() => { }, 1000 * 60);
        });
    }
};

// Sync database
db.sequelize.sync()
    .then(() => {
        console.log('Synced db.');
        startServer();
    })
    .catch((err) => {
        console.log('Sync db warning: ' + err.message);
        startServer();
    });

// Export app for testing
module.exports = app;
