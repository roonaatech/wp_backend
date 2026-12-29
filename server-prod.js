const path = require('path');
const https = require('https');
const fs = require('fs');
const dotenv = require('dotenv');
const envFile = fs.existsSync(path.resolve(__dirname, '.env.prod')) ? '.env.prod' : '.env';
dotenv.config({ path: path.resolve(__dirname, envFile), override: true });
console.log(`[PROD] Loaded environment from ${envFile}`);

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
const PORT = process.env.PORT || 3353;
console.log("[PROD] DB_HOST from env:", process.env.DB_HOST);

// SSL Certificate Configuration
const SSL_CERT_PATH = '/apps/workpulse/certs';
const sslOptions = {
    key: fs.readFileSync(path.join(SSL_CERT_PATH, 'private.key')),
    cert: fs.readFileSync(path.join(SSL_CERT_PATH, 'certificate.crt')),
    // Uncomment below if you have a CA bundle
    // ca: fs.readFileSync(path.join(SSL_CERT_PATH, 'ca-bundle.crt'))
};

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
    res.json({ message: 'Welcome to the WorkPulse Production API. Visit /api-docs for documentation.' });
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

// Sync database and start HTTPS server
db.sequelize.sync()
    .then(() => {
        console.log('[PROD] Synced db.');
        // Seed Email Templates
        require('./utils/seed_templates')();

        // Start Cron Jobs
        require('./utils/cron').startCronJobs();

        https.createServer(sslOptions, app).listen(PORT, () => {
            console.log(`[PROD] HTTPS Server is running on port ${PORT}.`);
            console.log(`[PROD] API Documentation available at https://api-workpulse.roonaa.in:${PORT}/api-docs`);
            // Keep process alive check
            setInterval(() => { }, 1000 * 60);
        });
    })
    .catch((err) => {
        console.log('[PROD] Failed to sync db: ' + err.message);
    });
