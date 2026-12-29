'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        const roleCols = await queryInterface.describeTable('roles');
        if (!roleCols.can_manage_app_distribution) {
            await queryInterface.addColumn('roles', 'can_manage_app_distribution', {
                type: Sequelize.BOOLEAN,
                allowNull: false,
                defaultValue: false,
                comment: 'Can upload new APK versions, edit release notes, toggle visibility, view version history, and delete APK versions'
            });
        }
    },

    async down(queryInterface) {
        const roleCols = await queryInterface.describeTable('roles');
        if (roleCols.can_manage_app_distribution) {
            await queryInterface.removeColumn('roles', 'can_manage_app_distribution');
        }
    }
};
