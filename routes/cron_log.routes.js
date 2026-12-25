const { authJwt } = require('../middleware');
const controller = require('../controllers/cron_log.controller');

module.exports = function (app) {
    app.use(function (req, res, next) {
        res.header(
            'Access-Control-Allow-Headers',
            'x-access-token, Origin, Content-Type, Accept'
        );
        next();
    });

    app.get('/api/crons/status', [authJwt.verifyToken, authJwt.canManageCrons], controller.getCronStatus);
    app.get('/api/crons/logs', [authJwt.verifyToken, authJwt.canManageCrons], controller.getCronLogs);
    app.get('/api/crons/logs/:id', [authJwt.verifyToken, authJwt.canManageCrons], controller.getCronLogDetails);
};
