const { authJwt } = require("../middleware");
const { verifyToken } = authJwt;
const controller = require("../controllers/admin.controller");
const multer = require("multer");
const fs = require("fs");

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const dir = "uploads/temp";
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
    },
    filename: function (req, file, cb) {
        cb(null, `bulk-${Date.now()}-${file.originalname}`);
    }
});
const upload = multer({ storage: storage });

module.exports = function (app) {
    app.use(function (req, res, next) {
        res.header(
            "Access-Control-Allow-Headers",
            "x-access-token, Origin, Content-Type, Accept"
        );
        next();
    });

    /**
     * @swagger
     * /api/admin/dashboard/stats:
     *   get:
     *     summary: Get dashboard statistics
     *     description: Fetch overall dashboard statistics including pending approvals, approved requests, and rejected requests
     *     tags: [Dashboard]
     *     security:
     *       - ApiKeyAuth: []
     *     responses:
     *       200:
     *         description: Dashboard statistics retrieved successfully
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 pending_leave_requests:
     *                   type: integer
     *                 pending_on_duty:
     *                   type: integer
     *                 approved_leave_requests:
     *                   type: integer
     *                 approved_on_duty:
     *                   type: integer
     *                 rejected_leave_requests:
     *                   type: integer
     *                 rejected_on_duty:
     *                   type: integer
     *       401:
     *         description: Unauthorized - Invalid or missing token
     */
    app.get("/api/admin/dashboard/stats", [verifyToken, authJwt.canAccessWebApp, authJwt.canViewDashboard], controller.getDashboardStats);

    /**
     * @swagger
     * /api/admin/dashboard/daily-trend:
     *   get:
     *     summary: Get daily approval trend data
     *     description: Fetch daily approval trends for a specified duration (7, 14, or 30 days)
     *     tags: [Dashboard]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: query
     *         name: days
     *         schema:
     *           type: integer
     *           enum: [7, 14, 30]
     *           default: 7
     *         description: Number of days to fetch trend data for
     *     responses:
     *       200:
     *         description: Daily trend data retrieved successfully
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 type: object
     *                 properties:
     *                   date:
     *                     type: string
     *                     format: date
     *                   approvals:
     *                     type: integer
     *       401:
     *         description: Unauthorized - Invalid or missing token
     */
    app.get("/api/admin/dashboard/daily-trend", [verifyToken, authJwt.canAccessWebApp, authJwt.canViewDashboard], controller.getDailyTrendData);

    /**
     * @swagger
     * /api/admin/dashboard/birthdays:
     *   get:
     *     summary: Get today's staff birthdays
     *     description: Fetch active staff members whose date of birth falls on today's date in the application timezone. Restricted to Human Resource and higher hierarchy roles.
     *     tags: [Dashboard]
     *     security:
     *       - ApiKeyAuth: []
     *     responses:
     *       200:
     *         description: Today's birthdays retrieved successfully
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 date:
     *                   type: string
     *                   format: date
     *                 count:
     *                   type: integer
     *                 birthdays:
     *                   type: array
     *                   items:
     *                     type: object
     *                     properties:
     *                       staff_id:
     *                         type: integer
     *                       name:
     *                         type: string
     *                       email:
     *                         type: string
     *                       date_of_birth:
     *                         type: string
     *                         format: date
     *                       day_month:
     *                         type: string
     *                       turning_age:
     *                         type: integer
     *                       image_path:
     *                         type: string
     *                       role_name:
     *                         type: string
     *       401:
     *         description: Unauthorized - Invalid or missing token
     *       403:
     *         description: Forbidden - Requires Human Resource or higher role
     */
    app.get("/api/admin/dashboard/birthdays", [verifyToken, authJwt.canViewBirthdays], controller.getTodaysBirthdays);
    app.get("/api/admin/dashboard/anniversaries", [verifyToken, authJwt.canViewAnniversaries], controller.getTodaysAnniversaries);

    /**
     * @swagger
     * /api/admin/dashboard/birthdays/send-wishes:
     *   post:
     *     summary: Send birthday wishes to today's celebrants
     *     description: Sends the "birthday_wish" template to each staff member's official and personal email. Already-sent wishes are skipped. Restricted to Human Resource and higher hierarchy roles.
     *     tags: [Dashboard]
     *     security:
     *       - ApiKeyAuth: []
     *     requestBody:
     *       required: false
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               staff_ids:
     *                 type: array
     *                 description: Staff to wish. Omit to wish everyone still pending today.
     *                 items:
     *                   type: integer
     *     responses:
     *       200:
     *         description: Wishes processed
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 message:
     *                   type: string
     *                 sent:
     *                   type: integer
     *                 skipped:
     *                   type: integer
     *                 failed:
     *                   type: integer
     *       403:
     *         description: Forbidden - Requires Human Resource or higher role
     *       404:
     *         description: None of the given staff have a birthday today
     *       502:
     *         description: All wish emails failed to send
     */
    app.post("/api/admin/dashboard/birthdays/send-wishes", [verifyToken, authJwt.canViewBirthdays], controller.sendBirthdayWishes);
    app.post("/api/admin/dashboard/anniversaries/send-wishes", [verifyToken, authJwt.canViewAnniversaries], controller.sendAnniversaryWishes);

    /**
     * @swagger
     * /api/admin/incomplete-profiles:
     *   get:
     *     summary: Get incomplete user profiles
     *     description: Fetch users with missing role or gender
     *     tags: [Admin]
     *     security:
     *       - ApiKeyAuth: []
     *     responses:
     *       200:
     *         description: List of incomplete profiles
     */
    app.get("/api/admin/incomplete-profiles", [verifyToken, authJwt.canManageUsers], controller.getIncompleteProfiles);

    /**
     * @swagger
     * /api/admin/calendar:
     *   get:
     *     summary: Get calendar events for leave and on-duty
     *     description: Fetch approved leave requests and on-duty logs for a specified month. Admins see all staff, managers see only their reportees.
     *     tags: [Calendar]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: query
     *         name: year
     *         schema:
     *           type: integer
     *         description: Year (e.g., 2025)
     *       - in: query
     *         name: month
     *         schema:
     *           type: integer
     *           minimum: 1
     *           maximum: 12
     *         description: Month (1-12)
     *     responses:
     *       200:
     *         description: Calendar events retrieved successfully
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 type: object
     *                 properties:
     *                   date:
     *                     type: string
     *                     format: date
     *                   type:
     *                     type: string
     *                     enum: [leave, on_duty]
     *                   staff_name:
     *                     type: string
     *                   title:
     *                     type: string
     *                   reason:
     *                     type: string
     *       401:
     *         description: Unauthorized - Invalid or missing token
     */
    app.get("/api/admin/calendar", [verifyToken, authJwt.canManageSchedule], controller.getCalendarEvents);

    /**
     * @swagger
     * /api/admin/calendar/debug:
     *   get:
     *     summary: Debug calendar data (troubleshooting)
     *     description: Get debug information about calendar data including reportees and counts. Admins see total counts, managers see reportee information.
     *     tags: [Calendar]
     *     security:
     *       - ApiKeyAuth: []
     *     responses:
     *       200:
     *         description: Debug information retrieved successfully
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 userId:
     *                   type: integer
     *                 userName:
     *                   type: string
     *                 isAdmin:
     *                   type: boolean
     *                 reportees:
     *                   type: array
     *                 leaveCounts:
     *                   type: object
     *                 onDutyCounts:
     *                   type: object
     *       401:
     *         description: Unauthorized - Invalid or missing token
     */
    app.get("/api/admin/calendar/debug", [verifyToken, authJwt.canManageSchedule], controller.debugCalendarData);

    /**
     * @swagger
     * /api/admin/users:
     *   get:
     *     summary: Get all users
     *     description: Retrieve a paginated list of all staff members
     *     tags: [Users]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: query
     *         name: page
     *         schema:
     *           type: integer
     *           default: 1
     *         description: Page number
     *       - in: query
     *         name: pageSize
     *         schema:
     *           type: integer
     *           default: 10
     *         description: Records per page
     *     responses:
     *       200:
     *         description: Users retrieved successfully
     *       401:
     *         description: Unauthorized
     *   post:
     *     summary: Create a new user
     *     description: Create a new staff member
     *     tags: [Users]
     *     security:
     *       - ApiKeyAuth: []
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               firstname:
     *                 type: string
     *               lastname:
     *                 type: string
     *               email:
     *                 type: string
     *               phonenumber:
     *                 type: string
     *               password:
     *                 type: string
     *               role:
     *                 type: string
     *     responses:
     *       200:
     *         description: User created successfully
     *       400:
     *         description: Invalid input
     *       401:
     *         description: Unauthorized
     */
    app.get("/api/admin/users", [verifyToken, authJwt.canViewUsers], controller.getAllUsers);

    // Service Accounts management routes
    app.get("/api/admin/service-accounts", [verifyToken, authJwt.canManageServiceAccounts], controller.getAllServiceAccounts);
    app.post("/api/admin/service-accounts", [verifyToken, authJwt.canManageServiceAccounts], controller.createServiceAccount);
    app.put("/api/admin/service-accounts/:id", [verifyToken, authJwt.canManageServiceAccounts], controller.updateServiceAccount);
    app.delete("/api/admin/service-accounts/:id", [verifyToken, authJwt.canManageServiceAccounts], controller.deleteServiceAccount);

    /**
     * @swagger
     * /api/admin/managers-admins:
     *   get:
     *     summary: Get all managers and admins
     *     description: Retrieve list of all managers and administrators
     *     tags: [Users]
     *     security:
     *       - ApiKeyAuth: []
     *     responses:
     *       200:
     *         description: Managers and admins retrieved successfully
     *       401:
     *         description: Unauthorized
     */
    app.get("/api/admin/managers-admins", [verifyToken, authJwt.canViewUsers], controller.getManagersAndAdmins);

    app.post("/api/admin/users", [verifyToken, authJwt.canManageUsers], controller.createUser);
    app.post("/api/admin/users/bulk-upload", [verifyToken, authJwt.canManageUsers, upload.single("file")], controller.bulkUploadUsers);

    /**
     * @swagger
     * /api/admin/users/{id}/yearly-history:
     *   get:
     *     summary: Get yearly history for a user
     *     description: Fetch yearly leave, time-off, and on-duty events for a specific user
     *     tags: [Users]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: integer
     *         description: Staff ID
     *       - in: query
     *         name: year
     *         schema:
     *           type: integer
     *         description: Year to fetch data for
     *     responses:
     *       200:
     *         description: Yearly history retrieved successfully
     *       401:
     *         description: Unauthorized
     *       403:
     *         description: Access denied
     */
    app.get("/api/admin/users/:id/yearly-history", [verifyToken, authJwt.canViewUsers], controller.getUserYearlyHistory);

    /**
     * @swagger
     * /api/admin/users/{id}/attendance-history:
     *   get:
     *     summary: Get yearly attendance history for a user
     *     description: Fetch present days (check-in/out) and absent working days for a specific user
     *     tags: [Users]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: integer
     *         description: Staff ID
     *       - in: query
     *         name: year
     *         schema:
     *           type: integer
     *         description: Year to fetch data for
     *     responses:
     *       200:
     *         description: Attendance history retrieved successfully
     *       401:
     *         description: Unauthorized
     *       403:
     *         description: Access denied
     */
    app.get("/api/admin/users/:id/attendance-history", [verifyToken, authJwt.canViewUsers], controller.getUserAttendanceHistory);

    app.get("/api/admin/users/:id/available-years", [verifyToken, authJwt.canViewUsers], controller.getUserAvailableYears);

    /**
     * @swagger
     * /api/admin/users/{id}:
     *   put:
     *     summary: Update user details
     *     description: Update information for a specific staff member
     *     tags: [Users]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: integer
     *         description: Staff ID
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *     responses:
     *       200:
     *         description: User updated successfully
     *       400:
     *         description: Invalid input
     *       401:
     *         description: Unauthorized
     */
    app.put("/api/admin/users/:id", [verifyToken, authJwt.canManageUsers], controller.updateUser);

    /**
     * @swagger
     * /api/admin/users/{id}/change-history:
     *   get:
     *     summary: Get change and audit history for a staff member
     *     description: Retrieve all recorded profile edits, org changes, leave allocations, and who made the changes
     *     tags: [Users]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: integer
     *     responses:
     *       200:
     *         description: Staff change history retrieved successfully
     */
    app.get("/api/admin/users/:id/change-history", [verifyToken, authJwt.canViewChangeHistory], controller.getStaffChangeHistory);

    /**
     * @swagger
     * /api/admin/users/{id}/reset-password:
     *   post:
     *     summary: Reset user password (Admin only)
     *     description: Allow admins to forcefully reset a user's password
     *     tags: [Users]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: integer
     *         description: Staff ID
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               newPassword:
     *                 type: string
     *                 minLength: 6
     *     responses:
     *       200:
     *         description: Password reset successfully
     *       400:
     *         description: Invalid password
     *       401:
     *         description: Unauthorized
     *       403:
     *         description: Access denied - Admin only
     */
    app.post("/api/admin/users/:id/reset-password", [verifyToken, authJwt.canManageUsers], controller.resetUserPassword);

    /**
     * @swagger
     * /api/admin/approvals:
     *   get:
     *     summary: Get pending approvals
     *     description: Retrieve a paginated list of pending leave and on-duty approvals
     *     tags: [Approvals]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: query
     *         name: page
     *         schema:
     *           type: integer
     *           default: 1
     *         description: Page number
     *       - in: query
     *         name: pageSize
     *         schema:
     *           type: integer
     *           default: 10
     *         description: Records per page
     *     responses:
     *       200:
     *         description: Approvals retrieved successfully
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 pagination:
     *                   $ref: '#/components/schemas/PaginationMeta'
     *                 leave_requests:
     *                   type: array
     *                   items:
     *                     $ref: '#/components/schemas/LeaveRequest'
     *                 on_duty_logs:
     *                   type: array
     *                   items:
     *                     $ref: '#/components/schemas/OnDutyLog'
     *       401:
     *         description: Unauthorized
     */
    app.get("/api/admin/approvals", [verifyToken, authJwt.isManagerOrAdmin], controller.getPendingApprovals);

    /**
     * @swagger
     * /api/admin/approvals/{id}:
     *   put:
     *     summary: Approve or reject an attendance request
     *     description: Update the approval status of a leave request or on-duty log
     *     tags: [Approvals]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: Request ID in format "type_id" (e.g., "leave_123" or "onduty_456")
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               status:
     *                 type: string
     *                 enum: [Approved, Rejected]
     *               rejection_reason:
     *                 type: string
     *                 description: Required if status is Rejected
     *     responses:
     *       200:
     *         description: Approval updated successfully
     *       400:
     *         description: Invalid input
     *       401:
     *         description: Unauthorized
     */
    app.put("/api/admin/approvals/:id", [verifyToken, authJwt.isManagerOrAdmin], controller.approveAttendance);

    /**
     * @swagger
     * /api/admin/reports:
     *   get:
     *     summary: Get attendance reports
     *     description: Retrieve detailed attendance reports with filtering and pagination
     *     tags: [Reports]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: query
     *         name: page
     *         schema:
     *           type: integer
     *           default: 1
     *       - in: query
     *         name: pageSize
     *         schema:
     *           type: integer
     *           default: 10
     *     responses:
     *       200:
     *         description: Reports retrieved successfully
     *       401:
     *         description: Unauthorized
     */
    app.get("/api/admin/reports", [verifyToken, authJwt.canViewReports], controller.getAttendanceReports);

    /**
     * @swagger
     * /api/admin/reports/monthly-summary:
     *   get:
     *     summary: Get monthly summary report
     *     description: Retrieve aggregated monthly totals of leave days, time-off hours, and on-duty hours per employee
     *     tags: [Reports]
     *     security:
     *       - ApiKeyAuth: []
     *     parameters:
     *       - in: query
     *         name: month
     *         required: true
     *         schema:
     *           type: integer
     *           minimum: 1
     *           maximum: 12
     *         description: Month number (1-12)
     *       - in: query
     *         name: year
     *         required: true
     *         schema:
     *           type: integer
     *         description: Year (e.g., 2026)
     *     responses:
     *       200:
     *         description: Monthly summary retrieved successfully
     *       400:
     *         description: Missing month or year parameters
     *       401:
     *         description: Unauthorized
     */
    app.get("/api/admin/reports/monthly-summary", [verifyToken, authJwt.canViewReports], controller.getMonthlySummary);

    // Single-Device Security & Proxy Attendance Routes
    app.get("/api/admin/device-violations", [verifyToken, authJwt.canViewReports], controller.getDeviceViolations);
    app.put("/api/admin/device-violations/:id", [verifyToken, authJwt.canManageUsers], controller.updateDeviceViolationStatus);
    app.post("/api/admin/reset-employee-device/:staffId", [verifyToken, authJwt.canManageUsers], controller.resetEmployeeDevice);
};
