const db = require("../models");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const { logActivity, getClientIp, getUserAgent } = require("../utils/activity.logger");
const emailService = require("../utils/email.service");

const User = db.user;
const Role = db.roles;
const LeaveType = db.leave_types;
const UserLeaveType = db.user_leave_types;
const EmployeeProfile = db.employee_profiles;
const EmployeeEducation = db.employee_educations;
const EmployeeExperience = db.employee_experiences;
const EmployeeFamilyMember = db.employee_family_members;
const EmployeeDocument = db.employee_documents;
const Op = db.Sequelize.Op;
const { normalizeWorkMode } = require("../utils/workmode.util");
const { normalizeEmploymentType } = require("../utils/employmentType.util");

// Helper to get error message
const getErrorMessage = (err) => {
    if (err.name === "SequelizeValidationError" || err.name === "SequelizeUniqueConstraintError") {
        return err.errors.map(e => `${e.path}: ${e.message}`).join(", ");
    }
    return err.message || "Some error occurred during the operation.";
};

/**
 * Onboard a new employee with core credentials and extended joining form data
 * POST /api/onboarding/employee
 */
exports.onboardEmployee = async (req, res) => {
    const {
        // User Credentials
        firstname, lastname, email, secondary_email, password, role, approving_manager_id, gender, abis_access, send_welcome_email,
        work_mode, hybrid_office_days, employment_type,
        date_of_joining,
        allocate_leaves,
        casual_leave_days,
        sick_leave_days,
        
        // Personal Details
        birthplace, height_weight, blood_group, date_of_birth, age, has_disability, disability_details,
        marital_status, no_of_children, hobbies, nationality, religion,
        
        // Addresses
        present_address, present_contact_no, permanent_address, permanent_contact_no,
        
        // Family Details
        father_name, father_age, father_occupation, father_work_status,
        mother_name, mother_age, mother_occupation,
        
        // Bank details
        bank_account_number, bank_ifsc_code, bank_name_address,
        
        // Consent & Signature Details
        consent_given, signature_name, onboarding_place, signature_data,
        
        // List data arrays (JSON stringified)
        educations, experiences, family_members
    } = req.body;

    const isSendWelcomeEmail = send_welcome_email === 'true' || send_welcome_email === true || send_welcome_email === 'on' || send_welcome_email === '1';

    // 1. Basic Field Validations
    if (!firstname || !lastname || !email || (!password && !isSendWelcomeEmail) || !role || !gender || !date_of_birth || !date_of_joining) {
        return res.status(400).send({
            message: "Firstname, lastname, email, role, gender, date of birth, date of joining, and password (unless welcome email option is checked) are required."
        });
    }

    const roleInt = parseInt(role);
    if (isNaN(roleInt) || roleInt === 0) {
        return res.status(400).send({ message: "Invalid Role value." });
    }

    // Begin sequelize transaction
    const transaction = await db.sequelize.transaction();

    try {
        // Validate role assignment hierarchy (HR context)
        const newRole = await Role.findByPk(roleInt);
        if (!newRole) {
            await transaction.rollback();
            return res.status(400).send({ message: "Invalid role specified." });
        }

        // Hierarchy check: prevent onboarding of higher hierarchy roles
        const callerUser = await User.findByPk(req.userId);
        const callerRole = callerUser ? await Role.findByPk(callerUser.role) : null;
        if (callerRole && newRole.hierarchy_level < callerRole.hierarchy_level) {
            await transaction.rollback();
            return res.status(403).send({
                message: "You do not have permission to onboard higher hierarchy roles."
            });
        }

        // Validate unique email
        const existingUser = await User.findOne({ where: { email: email } });
        if (existingUser) {
            await transaction.rollback();
            return res.status(409).send({ message: "Email already exists." });
        }

        // Hash password
        let tempPassword = password;
        if ((!tempPassword || tempPassword.trim() === '') && isSendWelcomeEmail) {
            // Generate a random 10-character temporary password
            tempPassword = Math.random().toString(36).substring(2, 12);
        }
        const hashedPassword = bcrypt.hashSync(tempPassword, 8);

        // Format work mode and hybrid in-office days
        const selectedWorkMode = normalizeWorkMode(work_mode);
        const selectedEmploymentType = normalizeEmploymentType(employment_type);
        let validHybridDays = null;
        if (selectedWorkMode === 'Hybrid') {
            const allowedDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            let rawDays = hybrid_office_days;
            if (typeof rawDays === 'string') {
                try {
                    rawDays = JSON.parse(rawDays);
                } catch {
                    rawDays = rawDays.split(',').map(s => s.trim());
                }
            }
            if (Array.isArray(rawDays)) {
                validHybridDays = rawDays.filter(d => allowedDays.includes(d));
            } else {
                validHybridDays = [];
            }
        }

        // Create basic user
        const user = await User.create({
            firstname,
            lastname,
            email,
            secondary_email: secondary_email || null,
            password: hashedPassword,
            role: roleInt,
            approving_manager_id: approving_manager_id ? parseInt(approving_manager_id) : null,
            gender: gender,
            abis_access: abis_access === 'true' || abis_access === true,
            work_mode: selectedWorkMode,
            hybrid_office_days: validHybridDays,
            employment_type: selectedEmploymentType,
            active: 1
        }, { transaction });

        // 2. Decode and save signature image if present
        let signaturePath = null;
        if (signature_data) {
            const dir = "uploads/signatures";
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            const base64Data = signature_data.replace(/^data:image\/png;base64,/, "");
            signaturePath = `${dir}/sig-${user.staffid}-${Date.now()}.png`;
            fs.writeFileSync(signaturePath, base64Data, "base64");
        }

        // Calculate age from date_of_birth
        let calculatedAge = age ? parseInt(age) : null;
        if (date_of_birth) {
            const birthDate = new Date(date_of_birth);
            const today = new Date();
            let ageVal = today.getFullYear() - birthDate.getFullYear();
            const monthDiff = today.getMonth() - birthDate.getMonth();
            if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
                ageVal--;
            }
            calculatedAge = ageVal;
        }

        let imagePath = null;
        if (req.files && req.files.length > 0) {
            const profileImageFile = req.files.find(f => f.fieldname === 'profile_image');
            if (profileImageFile) {
                imagePath = profileImageFile.path;
            } else {
                // Fallback to Passport Size Photograph document if profile_image is not uploaded
                const photoDocFile = req.files.find(f => f.fieldname === 'doc_photo' || f.fieldname === 'photo');
                if (photoDocFile) {
                    imagePath = photoDocFile.path;
                }
            }
        }

        // Create Extended Employee Profile
        await EmployeeProfile.create({
            staff_id: user.staffid,
            image_path: imagePath,
            birthplace,
            height_weight,
            blood_group,
            date_of_birth: date_of_birth || null,
            date_of_joining: date_of_joining || null,
            age: calculatedAge,
            has_disability: has_disability === 'true' || has_disability === true,
            disability_details: disability_details || null,
            marital_status,
            no_of_children: no_of_children ? parseInt(no_of_children) : 0,
            hobbies,
            nationality,
            religion,
            present_address,
            present_contact_no,
            permanent_address,
            permanent_contact_no,
            father_name,
            father_age: father_age ? parseInt(father_age) : null,
            father_occupation,
            father_work_status,
            mother_name,
            mother_age: mother_age ? parseInt(mother_age) : null,
            mother_occupation,
            bank_account_number,
            bank_ifsc_code,
            bank_name_address,
            consent_given: consent_given === 'true' || consent_given === true,
            signature_name,
            signature_path: signaturePath,
            signature_date: new Date(),
            onboarding_place
        }, { transaction });

        // 3. Process dynamic list arrays
        if (educations) {
            const eduList = typeof educations === "string" ? JSON.parse(educations) : educations;
            if (eduList && eduList.length > 0) {
                const eduData = eduList.map(edu => ({
                    staff_id: user.staffid,
                    qualification: edu.qualification,
                    specialization: edu.specialization || null,
                    grade: edu.grade || null,
                    university_city: edu.university_city || null,
                    year_of_completion: edu.year_of_completion ? parseInt(edu.year_of_completion) : null
                }));
                await EmployeeEducation.bulkCreate(eduData, { transaction });
            }
        }

        if (experiences) {
            const expList = typeof experiences === "string" ? JSON.parse(experiences) : experiences;
            if (expList && expList.length > 0) {
                const expData = expList.map(exp => ({
                    staff_id: user.staffid,
                    post_held: exp.post_held,
                    department_function: exp.department_function || null,
                    company_name: exp.company_name,
                    city: exp.city || null,
                    tenure: exp.tenure || null
                }));
                await EmployeeExperience.bulkCreate(expData, { transaction });
            }
        }

        if (family_members) {
            const famList = typeof family_members === "string" ? JSON.parse(family_members) : family_members;
            if (famList && famList.length > 0) {
                const famData = famList.map(fam => ({
                    staff_id: user.staffid,
                    name: fam.name,
                    relationship: fam.relationship || "Brother",
                    work_status: fam.work_status || null,
                    educational_status: fam.educational_status || null,
                    marital_status: fam.marital_status || null,
                    residing_in: fam.residing_in || null
                }));
                await EmployeeFamilyMember.bulkCreate(famData, { transaction });
            }
        }

        // 4. File attachments uploads
        if (req.files && req.files.length > 0) {
            const nonImageFiles = req.files.filter(file => file.fieldname !== 'profile_image');
            if (nonImageFiles.length > 0) {
                const docsToCreate = nonImageFiles.map(file => {
                    const docType = file.fieldname.replace(/^doc_/, "");
                    return {
                        staff_id: user.staffid,
                        document_type: docType,
                        file_name: file.originalname,
                        file_path: file.path,
                        file_size: file.size
                    };
                });
                await EmployeeDocument.bulkCreate(docsToCreate, { transaction });
            }
        }

        // 5. Allocate casual and sick leave if requested
        const allocatedLeavesSummary = [];
        const shouldAllocateLeaves = allocate_leaves === true || allocate_leaves === 'true';
        if (shouldAllocateLeaves) {
            const casualDays = parseInt(casual_leave_days !== undefined && casual_leave_days !== '' ? casual_leave_days : 6);
            const sickDays = parseInt(sick_leave_days !== undefined && sick_leave_days !== '' ? sick_leave_days : 6);

            // 1. Allocate Casual Leave
            if (!isNaN(casualDays) && casualDays > 0) {
                const casualLeaveType = await LeaveType.findOne({
                    where: {
                        name: { [Op.like]: '%Casual%' },
                        status: true
                    },
                    transaction
                });

                if (casualLeaveType) {
                    const existingAssignment = await UserLeaveType.findOne({
                        where: { user_id: user.staffid, leave_type_id: casualLeaveType.id },
                        transaction
                    });

                    if (existingAssignment) {
                        await existingAssignment.update({ days_allowed: casualDays }, { transaction });
                    } else {
                        await UserLeaveType.create({
                            user_id: user.staffid,
                            leave_type_id: casualLeaveType.id,
                            days_allowed: casualDays,
                            days_used: 0
                        }, { transaction });
                    }
                    allocatedLeavesSummary.push(`${casualDays} days Casual Leave`);
                }
            }

            // 2. Allocate Sick Leave
            if (!isNaN(sickDays) && sickDays > 0) {
                const sickLeaveType = await LeaveType.findOne({
                    where: {
                        name: { [Op.like]: '%Sick%' },
                        status: true
                    },
                    transaction
                });

                if (sickLeaveType) {
                    const existingAssignment = await UserLeaveType.findOne({
                        where: { user_id: user.staffid, leave_type_id: sickLeaveType.id },
                        transaction
                    });

                    if (existingAssignment) {
                        await existingAssignment.update({ days_allowed: sickDays }, { transaction });
                    } else {
                        await UserLeaveType.create({
                            user_id: user.staffid,
                            leave_type_id: sickLeaveType.id,
                            days_allowed: sickDays,
                            days_used: 0
                        }, { transaction });
                    }
                    allocatedLeavesSummary.push(`${sickDays} days Sick Leave`);
                }
            }
        }

        // Commit transaction
        await transaction.commit();

        // Log administrative action
        const leavesNote = allocatedLeavesSummary.length > 0 ? ` (${allocatedLeavesSummary.join(', ')} allocated)` : '';
        await logActivity({
            admin_id: req.userId,
            action: "CREATE",
            entity: "UserOnboarding",
            entity_id: user.staffid,
            affected_user_id: user.staffid,
            description: `Onboarded new employee ${user.firstname} ${user.lastname} via Onboard Manually method${leavesNote}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Send Welcome Email if requested
        console.log("[Onboarding] Manual onboarding send_welcome_email value received:", send_welcome_email);
        if (send_welcome_email === 'true' || send_welcome_email === true || send_welcome_email === 'on' || send_welcome_email === '1') {
            try {
                const appUrl = req.headers.origin || "http://localhost:5173";
                const emailSubject = "Welcome to WorkPulse - Complete Your Profile Activation";
                const emailBody = `
                    <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 30px; border: 1px solid #f1f5f9; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); background-color: #ffffff;">
                        <div style="text-align: center; margin-bottom: 30px;">
                            <h1 style="color: #4f46e5; margin: 0; font-size: 28px; font-weight: 800; letter-spacing: -0.05em;">WorkPulse</h1>
                            <p style="color: #64748b; font-size: 14px; margin-top: 5px;">Your Employee Management & Collaboration Hub</p>
                        </div>
                        <div style="background-color: #faf5ff; border: 1px solid #f3e8ff; border-radius: 12px; padding: 20px; margin-bottom: 25px;">
                            <h2 style="color: #581c87; margin-top: 0; font-size: 18px; font-weight: 700;">Welcome to the Team, ${firstname}!</h2>
                            <p style="color: #6b21a8; font-size: 14px; line-height: 1.5; margin-bottom: 0;">
                                Your employee profile has been successfully initialized by Human Resources. To activate your account, you must complete your profile audit, sign the employment declaration, and set your new password.
                            </p>
                        </div>
                        <div style="margin-bottom: 25px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px;">
                            <h3 style="color: #1e293b; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Your Temporary Login Credentials</h3>
                            <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                                <tr>
                                    <td style="padding: 6px 0; color: #64748b; width: 120px; font-weight: 500;">Primary Email:</td>
                                    <td style="padding: 6px 0; color: #1e293b; font-weight: 600;">${email}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 6px 0; color: #64748b; width: 120px; font-weight: 500;">Temp Password:</td>
                                    <td style="padding: 6px 0; color: #e11d48; font-family: monospace; font-weight: 700; font-size: 15px;">${tempPassword}</td>
                                </tr>
                            </table>
                        </div>
                        <div style="text-align: center; margin: 35px 0;">
                            <a href="${appUrl}/login" style="background-color: #4f46e5; color: #ffffff; padding: 14px 30px; font-weight: 700; font-size: 14px; text-decoration: none; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(79, 70, 229, 0.25); display: inline-block;">Log In & Activate Profile</a>
                        </div>
                        <div style="border-top: 1px solid #f1f5f9; padding-top: 20px; text-align: center; font-size: 11px; color: #94a3b8;">
                            <p style="margin: 0;">If you have any questions or require assistance, please contact the HR Department.</p>
                            <p style="margin: 5px 0 0;">WorkPulse Security Team © ${new Date().getFullYear()}</p>
                        </div>
                    </div>
                `;
                
                await emailService.sendEmail(email, emailSubject, emailBody);
            } catch (emailErr) {
                console.error("[EmailService] Failed to send welcome onboarding email:", emailErr);
            }
        }

        res.status(201).send({
            message: `Employee successfully onboarded.${allocatedLeavesSummary.length > 0 ? ` Allocated ${allocatedLeavesSummary.join(' and ')}.` : ''}`,
            staffid: user.staffid,
            firstname: user.firstname,
            lastname: user.lastname,
            email: user.email
        });

    } catch (err) {
        console.error("Error onboarding employee:", err);
        await transaction.rollback();
        res.status(500).send({
            message: getErrorMessage(err)
        });
    }
};

/**
 * Get full extended profile of an employee including all joining form records
 * GET /api/onboarding/employee/:id
 */
exports.getEmployeeExtendedProfile = async (req, res) => {
    const { id } = req.params;

    try {
        const user = await User.findByPk(id, {
            attributes: ['staffid', 'userid', 'firstname', 'lastname', 'email', 'secondary_email', 'role', 'active', 'approving_manager_id', 'gender', 'last_login', 'abis_access', 'face_image_path', 'face_registered_at', 'work_mode', 'hybrid_office_days', 'employment_type'],
            include: [
                { model: EmployeeProfile, as: 'profile_info' },
                { model: EmployeeEducation, as: 'educations' },
                { model: EmployeeExperience, as: 'experiences' },
                { model: EmployeeFamilyMember, as: 'family_members' },
                { model: EmployeeDocument, as: 'documents' }
            ]
        });

        if (!user) {
            return res.status(404).send({ message: "Employee not found." });
        }

        // Hierarchy check: prevent viewing higher hierarchy profiles
        const callerUser = await User.findByPk(req.userId);
        const callerRole = callerUser ? await Role.findByPk(callerUser.role) : null;
        const targetRole = await Role.findByPk(user.role);
        if (callerRole && targetRole && targetRole.hierarchy_level < callerRole.hierarchy_level) {
            return res.status(403).send({
                message: "Access denied. You do not have permission to view higher hierarchy profiles."
            });
        }

        // Fallback to Passport Size Photograph document if profile_info.image_path is not uploaded
        if ((!user.profile_info || !user.profile_info.image_path) && user.documents) {
            const photoDoc = user.documents.find(d => d.document_type === 'photo');
            if (photoDoc) {
                if (!user.profile_info) {
                    user.setDataValue('profile_info', { image_path: photoDoc.file_path });
                } else {
                    user.profile_info.image_path = photoDoc.file_path;
                }
            }
        }

        // Only Super Admin (hierarchy_level === 0) can see registered face biometric data and mobile unique details
        const isCallerSuperAdmin = callerRole && callerRole.hierarchy_level === 0;
        if (!isCallerSuperAdmin) {
            user.setDataValue('face_image_path', null);
            user.setDataValue('face_registered_at', null);
            user.setDataValue('bound_device', null);
        } else {
            const activeDevice = await db.employee_devices.findOne({
                where: { staff_id: user.staffid, is_active: true }
            });
            user.setDataValue('bound_device', activeDevice);
        }

        const assignedLeaveCount = await db.user_leave_types.count({
            where: { user_id: user.staffid }
        });
        user.setDataValue('assigned_leave_count', assignedLeaveCount);

        res.status(200).send(user);

    } catch (err) {
        console.error("Error fetching employee extended profile:", err);
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

/**
 * Update employee extended joining profile
 * PUT /api/onboarding/employee/:id
 */
exports.updateEmployeeExtendedProfile = async (req, res) => {
    const { id } = req.params;
    const {
        // User Credentials
        firstname, lastname, email, secondary_email, password, role, approving_manager_id, gender, active, abis_access,
        work_mode, hybrid_office_days, employment_type,
        date_of_joining,
        
        // Personal Details
        birthplace, height_weight, blood_group, date_of_birth, age, has_disability, disability_details,
        marital_status, no_of_children, hobbies, nationality, religion, image_path,
        
        // Addresses
        present_address, present_contact_no, permanent_address, permanent_contact_no,
        
        // Family Details
        father_name, father_age, father_occupation, father_work_status,
        mother_name, mother_age, mother_occupation,
        
        // Bank details
        bank_account_number, bank_ifsc_code, bank_name_address,
        
        // Consent & Signature Details
        consent_given, signature_name, onboarding_place, signature_data,
        
        // List data arrays
        educations, experiences, family_members
    } = req.body;

    const transaction = await db.sequelize.transaction();

    try {
        const user = await User.findByPk(id);
        if (!user) {
            await transaction.rollback();
            return res.status(404).send({ message: "Employee not found." });
        }

        // Hierarchy check: prevent editing higher hierarchy profiles
        const callerUser = await User.findByPk(req.userId);
        const callerRole = callerUser ? await Role.findByPk(callerUser.role) : null;
        const targetRole = await Role.findByPk(user.role);
        if (callerRole && targetRole && targetRole.hierarchy_level < callerRole.hierarchy_level) {
            await transaction.rollback();
            return res.status(403).send({
                message: "Access denied. You do not have permission to modify higher hierarchy profiles."
            });
        }

        // Scope check: users editing via can_manage_users='subordinates' can only edit direct subordinates
        const hasFullEditAccess = callerRole && (
            callerRole.can_manage_onboarding === true ||
            callerRole.can_manage_users === 'all' ||
            callerRole.hierarchy_level === 0
        );
        if (!hasFullEditAccess) {
            const isSubordinate = callerRole &&
                callerRole.can_manage_users === 'subordinates' &&
                parseInt(user.approving_manager_id) === parseInt(req.userId);
            if (!isSubordinate) {
                await transaction.rollback();
                return res.status(403).send({
                    message: "Access denied. You can only edit profiles of your subordinates."
                });
            }
        }

        // Validate basic fields
        if (!firstname || !lastname || !email || !role || !date_of_birth || !date_of_joining) {
            await transaction.rollback();
            return res.status(400).send({ message: "Firstname, lastname, email, role, date of birth, and date of joining are required." });
        }

        // Validate unique email if it's changing
        if (email && email !== user.email) {
            const existingUser = await User.findOne({
                where: {
                    email: email,
                    staffid: { [Op.ne]: id }
                }
            });
            if (existingUser) {
                await transaction.rollback();
                return res.status(409).send({ message: "Email already exists." });
            }
        }

        const roleInt = parseInt(role);

        // Hierarchy check: prevent assigning a role of higher hierarchy
        const newRole = await Role.findByPk(roleInt);
        if (callerRole && newRole && newRole.hierarchy_level < callerRole.hierarchy_level) {
            await transaction.rollback();
            return res.status(403).send({
                message: "Access denied. You do not have permission to assign higher hierarchy roles."
            });
        }

        const previousManagerId = user.approving_manager_id;

        // Update core user
        const updateUserData = {
            firstname,
            lastname,
            email,
            secondary_email: secondary_email !== undefined ? secondary_email : user.secondary_email,
            role: roleInt,
            approving_manager_id: approving_manager_id ? parseInt(approving_manager_id) : null,
            gender,
            abis_access: abis_access !== undefined ? (abis_access === 'true' || abis_access === true) : user.abis_access,
            active: active !== undefined ? parseInt(active) : user.active
        };

        // Capture diffs for change history
        const oldVals = {};
        const newVals = {};
        const changeDescriptions = [];

        // Core user field diffs
        if (firstname && firstname.trim() !== (user.firstname || '').trim()) {
            oldVals.firstname = user.firstname;
            newVals.firstname = firstname.trim();
            changeDescriptions.push('first name');
        }
        if (lastname && lastname.trim() !== (user.lastname || '').trim()) {
            oldVals.lastname = user.lastname;
            newVals.lastname = lastname.trim();
            changeDescriptions.push('last name');
        }
        if (email && email.trim() !== (user.email || '').trim()) {
            oldVals.email = user.email;
            newVals.email = email.trim();
            changeDescriptions.push('email');
        }
        if (secondary_email !== undefined && (secondary_email || '').trim() !== (user.secondary_email || '').trim()) {
            oldVals.secondary_email = user.secondary_email || 'None';
            newVals.secondary_email = secondary_email || 'None';
            changeDescriptions.push('secondary email');
        }
        if (gender && gender !== user.gender) {
            oldVals.gender = user.gender || 'None';
            newVals.gender = gender;
            changeDescriptions.push('gender');
        }
        if (abis_access !== undefined) {
            const newAbis = (abis_access === 'true' || abis_access === true);
            const oldAbis = Boolean(user.abis_access);
            if (newAbis !== oldAbis) {
                oldVals.abis_access = oldAbis;
                newVals.abis_access = newAbis;
                changeDescriptions.push('ABIS access');
            }
        }
        if (active !== undefined && parseInt(active) !== user.active) {
            oldVals.active = user.active === 1;
            newVals.active = parseInt(active) === 1;
            changeDescriptions.push(parseInt(active) === 1 ? 'activated account' : 'deactivated account');
        }

        // Manager diff
        const oldMgrId = user.approving_manager_id;
        const newMgrId = updateUserData.approving_manager_id;
        if (oldMgrId !== newMgrId) {
            let oldMgrName = 'None';
            let newMgrName = 'None';
            if (oldMgrId) {
                const m = await User.findByPk(oldMgrId);
                oldMgrName = m ? `${m.firstname} ${m.lastname}` : `User #${oldMgrId}`;
            }
            if (newMgrId) {
                const m = await User.findByPk(newMgrId);
                newMgrName = m ? `${m.firstname} ${m.lastname}` : `User #${newMgrId}`;
            }
            oldVals.approving_manager = oldMgrName;
            newVals.approving_manager = newMgrName;
            changeDescriptions.push(`reporting manager from "${oldMgrName}" to "${newMgrName}"`);
        }

        // Role diff
        if (user.role !== roleInt) {
            const oldR = await Role.findByPk(user.role);
            const oldRName = oldR ? (oldR.display_name || oldR.name) : `Role #${user.role}`;
            const newRName = newRole ? (newRole.display_name || newRole.name) : `Role #${roleInt}`;
            oldVals.role = oldRName;
            newVals.role = newRName;
            changeDescriptions.push(`role from "${oldRName}" to "${newRName}"`);
        }

        if (work_mode !== undefined) {
            const selectedWorkMode = normalizeWorkMode(work_mode);
            updateUserData.work_mode = selectedWorkMode;
            if (user.work_mode !== selectedWorkMode) {
                oldVals.work_mode = user.work_mode || 'None';
                newVals.work_mode = selectedWorkMode;
                changeDescriptions.push(`work mode to "${selectedWorkMode}"`);
            }

            if (selectedWorkMode === 'Hybrid') {
                const allowedDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
                let rawDays = hybrid_office_days !== undefined ? hybrid_office_days : user.hybrid_office_days;
                if (typeof rawDays === 'string') {
                    try {
                        rawDays = JSON.parse(rawDays);
                    } catch {
                        rawDays = rawDays.split(',').map(s => s.trim());
                    }
                }
                if (Array.isArray(rawDays)) {
                    updateUserData.hybrid_office_days = rawDays.filter(d => allowedDays.includes(d));
                } else {
                    updateUserData.hybrid_office_days = [];
                }
            } else {
                updateUserData.hybrid_office_days = null;
            }
        }

        if (employment_type !== undefined) {
            const selectedEmpType = normalizeEmploymentType(employment_type);
            updateUserData.employment_type = selectedEmpType;
            if (user.employment_type !== selectedEmpType) {
                oldVals.employment_type = user.employment_type || 'Full-time';
                newVals.employment_type = selectedEmpType;
                changeDescriptions.push(`employment type to "${selectedEmpType}"`);
            }
        }

        if (password) {
            updateUserData.password = bcrypt.hashSync(password, 8);
            updateUserData.last_login = null; // Force password change on next login
            newVals.password_changed = true;
            changeDescriptions.push('password updated');
        }

        await user.update(updateUserData, { transaction });

        // Update profile
        let profile = await EmployeeProfile.findOne({ where: { staff_id: id } });

        // Decode and save signature image if present in edit
        let signaturePath = profile ? profile.signature_path : null;
        if (signature_data && signature_data.startsWith("data:image/png;base64,")) {
            const dir = "uploads/signatures";
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const base64Data = signature_data.replace(/^data:image\/png;base64,/, "");
            signaturePath = `${dir}/sig-${id}-${Date.now()}.png`;
            fs.writeFileSync(signaturePath, base64Data, "base64");
        }

        // Calculate age from date_of_birth
        let calculatedAge = age ? parseInt(age) : null;
        if (date_of_birth) {
            const birthDate = new Date(date_of_birth);
            const today = new Date();
            let ageVal = today.getFullYear() - birthDate.getFullYear();
            const monthDiff = today.getMonth() - birthDate.getMonth();
            if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
                ageVal--;
            }
            calculatedAge = ageVal;
        }

        let profileImagePath = profile ? profile.image_path : null;
        if (image_path === '') {
            if (profile && profile.image_path) {
                try {
                    if (fs.existsSync(profile.image_path)) {
                        fs.unlinkSync(profile.image_path);
                    }
                } catch (e) {
                    console.error("Failed to delete old profile image:", e);
                }
            }
            profileImagePath = null;
        }

        if (req.files && req.files.length > 0) {
            const profileImageFile = req.files.find(f => f.fieldname === 'profile_image');
            if (profileImageFile) {
                if (profile && profile.image_path) {
                    try {
                        if (fs.existsSync(profile.image_path)) {
                            fs.unlinkSync(profile.image_path);
                        }
                    } catch (e) {
                        console.error("Failed to delete old profile image:", e);
                    }
                }
                profileImagePath = profileImageFile.path;
            }
        }

        // If profile image is not uploaded, check if doc_photo is uploaded or exists
        if (!profileImagePath) {
            const photoDocFile = req.files ? req.files.find(f => f.fieldname === 'doc_photo' || f.fieldname === 'photo') : null;
            if (photoDocFile) {
                profileImagePath = photoDocFile.path;
            } else if (image_path !== '') {
                const existingPhotoDoc = await EmployeeDocument.findOne({
                    where: { staff_id: id, document_type: 'photo' },
                    order: [['id', 'DESC']],
                    transaction
                });
                if (existingPhotoDoc) {
                    profileImagePath = existingPhotoDoc.file_path;
                }
            }
        }

        const profileData = {
            birthplace,
            height_weight,
            blood_group,
            date_of_birth: date_of_birth !== undefined ? date_of_birth : (profile ? profile.date_of_birth : null),
            date_of_joining: date_of_joining !== undefined ? (date_of_joining || null) : (profile ? profile.date_of_joining : null),
            age: calculatedAge,
            image_path: profileImagePath,
            has_disability: has_disability === 'true' || has_disability === true,
            disability_details: disability_details || null,
            marital_status,
            no_of_children: no_of_children ? parseInt(no_of_children) : 0,
            hobbies,
            nationality,
            religion,
            present_address,
            present_contact_no,
            permanent_address,
            permanent_contact_no,
            father_name,
            father_age: father_age ? parseInt(father_age) : null,
            father_occupation,
            father_work_status,
            mother_name,
            mother_age: mother_age ? parseInt(mother_age) : null,
            mother_occupation,
            bank_account_number,
            bank_ifsc_code,
            bank_name_address,
            consent_given: consent_given !== undefined ? (consent_given === 'true' || consent_given === true) : (profile ? profile.consent_given : false),
            signature_name: (signature_name && signature_name.trim()) ? signature_name.trim() : (profile ? profile.signature_name : null),
            signature_path: signaturePath || (profile ? profile.signature_path : null),
            onboarding_place: (onboarding_place && onboarding_place.trim()) ? onboarding_place.trim() : (profile ? profile.onboarding_place : null)
        };

        // If profile was Pending_HR_Approval and all required approval details (including assigned leaves) are now present, mark as Completed
        if (profile && profile.onboarding_status === 'Pending_HR_Approval') {
            const assignedLeaveCount = await db.user_leave_types.count({
                where: { user_id: id },
                transaction
            });
            const hasAllApprovalDetails = Boolean(
                updateUserData.email &&
                updateUserData.role &&
                updateUserData.approving_manager_id &&
                profileData.date_of_joining &&
                (updateUserData.work_mode || user.work_mode) &&
                (updateUserData.employment_type || user.employment_type) &&
                assignedLeaveCount > 0
            );
            if (hasAllApprovalDetails) {
                profileData.onboarding_status = 'Completed';
                oldVals.onboarding_status = 'Pending_HR_Approval';
                newVals.onboarding_status = 'Completed';
                changeDescriptions.push('completed HR onboarding approval');
            }
        }

        // Compare profile fields
        const profileFieldLabels = {
            date_of_joining: 'date of joining',
            date_of_birth: 'date of birth',
            birthplace: 'birth place',
            height_weight: 'height & weight',
            blood_group: 'blood group',
            marital_status: 'marital status',
            no_of_children: 'number of children',
            hobbies: 'hobbies',
            nationality: 'nationality',
            religion: 'religion',
            present_address: 'present address',
            present_contact_no: 'present contact',
            permanent_address: 'permanent address',
            permanent_contact_no: 'permanent contact',
            father_name: 'father name',
            father_age: 'father age',
            father_occupation: 'father occupation',
            father_work_status: 'father work status',
            mother_name: 'mother name',
            mother_age: 'mother age',
            mother_occupation: 'mother occupation',
            bank_account_number: 'bank account number',
            bank_ifsc_code: 'bank IFSC code',
            bank_name_address: 'bank name & branch',
            onboarding_place: 'joining location'
        };

        const normalizeVal = (v) => {
            if (v === null || v === undefined) return '';
            if (v instanceof Date) return v.toISOString().split('T')[0];
            return String(v).trim();
        };

        if (profile) {
            for (const [fKey, fLabel] of Object.entries(profileFieldLabels)) {
                if (profileData[fKey] !== undefined) {
                    const oldV = normalizeVal(profile[fKey]);
                    const newV = normalizeVal(profileData[fKey]);
                    if (oldV !== newV) {
                        oldVals[fKey] = profile[fKey] || 'None';
                        newVals[fKey] = profileData[fKey] || 'None';
                        changeDescriptions.push(fLabel);
                    }
                }
            }

            if (profileData.has_disability !== undefined) {
                const oldDis = Boolean(profile.has_disability);
                const newDis = Boolean(profileData.has_disability);
                if (oldDis !== newDis) {
                    oldVals.has_disability = oldDis;
                    newVals.has_disability = newDis;
                    changeDescriptions.push('disability status');
                }
            }

            if (profileImagePath && profile.image_path !== profileImagePath) {
                oldVals.profile_image = profile.image_path ? 'Previous photo' : 'None';
                newVals.profile_image = 'New photo uploaded';
                changeDescriptions.push('profile photo');
            }
        }

        if (profile) {
            await profile.update(profileData, { transaction });
        } else {
            await EmployeeProfile.create({
                staff_id: id,
                ...profileData,
                signature_date: new Date()
            }, { transaction });
        }

        // Update list arrays by replacing existing ones to avoid primary key collisions
        // 1. Qualifications
        await EmployeeEducation.destroy({ where: { staff_id: id }, transaction });
        if (educations) {
            const eduList = typeof educations === "string" ? JSON.parse(educations) : educations;
            if (eduList && eduList.length > 0) {
                const eduData = eduList.map(edu => ({
                    staff_id: id,
                    qualification: edu.qualification,
                    specialization: edu.specialization || null,
                    grade: edu.grade || null,
                    university_city: edu.university_city || null,
                    year_of_completion: edu.year_of_completion ? parseInt(edu.year_of_completion) : null
                }));
                await EmployeeEducation.bulkCreate(eduData, { transaction });
            }
        }

        // 2. Experiences
        await EmployeeExperience.destroy({ where: { staff_id: id }, transaction });
        if (experiences) {
            const expList = typeof experiences === "string" ? JSON.parse(experiences) : experiences;
            if (expList && expList.length > 0) {
                const expData = expList.map(exp => ({
                    staff_id: id,
                    post_held: exp.post_held,
                    department_function: exp.department_function || null,
                    company_name: exp.company_name,
                    city: exp.city || null,
                    tenure: exp.tenure || null
                }));
                await EmployeeExperience.bulkCreate(expData, { transaction });
            }
        }

        // 3. Siblings
        await EmployeeFamilyMember.destroy({ where: { staff_id: id }, transaction });
        if (family_members) {
            const famList = typeof family_members === "string" ? JSON.parse(family_members) : family_members;
            if (famList && famList.length > 0) {
                const famData = famList.map(fam => ({
                    staff_id: id,
                    name: fam.name,
                    relationship: fam.relationship || "Brother",
                    work_status: fam.work_status || null,
                    educational_status: fam.educational_status || null,
                    marital_status: fam.marital_status || null,
                    residing_in: fam.residing_in || null
                }));
                await EmployeeFamilyMember.bulkCreate(famData, { transaction });
            }
        }

        // 4. File attachments uploads
        if (req.files && req.files.length > 0) {
            const nonImageFiles = req.files.filter(file => file.fieldname !== 'profile_image');
            if (nonImageFiles.length > 0) {
                const docNames = nonImageFiles.map(f => f.fieldname.replace(/^doc_/, "")).join(', ');
                newVals.documents = `Uploaded: ${docNames}`;
                changeDescriptions.push(`documents (${docNames})`);

                // Delete previous physical file and DB record of same type to prevent duplicates
                for (const file of nonImageFiles) {
                    const docType = file.fieldname.replace(/^doc_/, "");
                    const existingDoc = await EmployeeDocument.findOne({
                        where: { staff_id: id, document_type: docType },
                        transaction
                    });
                    if (existingDoc) {
                        try {
                            if (fs.existsSync(existingDoc.file_path)) {
                                fs.unlinkSync(existingDoc.file_path);
                            }
                        } catch (err) {
                            console.error(`Failed to delete previous physical document file at ${existingDoc.file_path}:`, err);
                        }
                        await existingDoc.destroy({ transaction });
                    }
                }

                const docsToCreate = nonImageFiles.map(file => {
                    const docType = file.fieldname.replace(/^doc_/, "");
                    return {
                        staff_id: id,
                        document_type: docType,
                        file_name: file.originalname,
                        file_path: file.path,
                        file_size: file.size
                    };
                });
                await EmployeeDocument.bulkCreate(docsToCreate, { transaction });
            }
        }

        await transaction.commit();

        // Log admin update with diffs
        const hasOrgChanges = Boolean(newVals.approving_manager || newVals.role || newVals.work_mode || newVals.employment_type || newVals.active !== undefined);
        
        // Build clear, informative description
        let description = '';
        if (changeDescriptions.length === 0) {
            description = `Profile reviewed and saved with no changes for employee ${user.firstname} ${user.lastname}`;
        } else if (changeDescriptions.length <= 4) {
            description = `Updated ${changeDescriptions.join(', ')} for employee ${user.firstname} ${user.lastname}`;
        } else {
            const firstFew = changeDescriptions.slice(0, 3).join(', ');
            const remaining = changeDescriptions.length - 3;
            description = `Updated ${firstFew} and ${remaining} more field(s) for employee ${user.firstname} ${user.lastname}`;
        }

        await logActivity({
            admin_id: req.userId,
            action: "UPDATE",
            entity: hasOrgChanges ? "User" : "UserOnboarding",
            entity_id: id,
            affected_user_id: id,
            old_values: Object.keys(oldVals).length > 0 ? oldVals : null,
            new_values: Object.keys(newVals).length > 0 ? newVals : null,
            description,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Notify employee and new manager if reporting manager changed
        if (updateUserData.approving_manager_id && parseInt(previousManagerId || 0, 10) !== parseInt(updateUserData.approving_manager_id, 10)) {
            const { notifyManagerChange } = require("../utils/seed_manager_change_templates");
            notifyManagerChange({
                employee: { ...user.toJSON(), email: updateUserData.email, firstname: updateUserData.firstname, lastname: updateUserData.lastname },
                oldManagerId: previousManagerId,
                newManagerId: updateUserData.approving_manager_id,
                changedByUserId: req.userId
            });
        }

        res.status(200).send({ message: "Employee profile successfully updated." });

    } catch (err) {
        console.error("Error updating employee profile:", err);
        await transaction.rollback();
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

/**
 * Securely download candidate's uploaded attachment files after permission validations
 * GET /api/onboarding/employee/:id/document/:docId
 */
exports.downloadEmployeeDocument = async (req, res) => {
    const { id, docId } = req.params;

    try {
        const loggedInUserId = req.userId;
        const requestedEmployeeId = parseInt(id);

        if (loggedInUserId !== requestedEmployeeId) {
            // Check if the logged-in user has permission to view users
            const loggedInUser = await User.findByPk(loggedInUserId);
            if (!loggedInUser) {
                return res.status(403).send({ message: "Access denied. User not found." });
            }
            const role = await Role.findByPk(loggedInUser.role);
            const hasPermission = role && (
                role.can_view_users === 'all' || role.can_view_users === 'subordinates' ||
                role.can_manage_users === 'all' || role.can_manage_users === 'subordinates'
            );
            if (!hasPermission) {
                return res.status(403).send({ message: "Access denied. You do not have permission to view this document." });
            }

            // Hierarchy check for document downloads
            const targetUser = await User.findByPk(requestedEmployeeId);
            if (targetUser) {
                const targetRole = await Role.findByPk(targetUser.role);
                if (role && targetRole && targetRole.hierarchy_level < role.hierarchy_level) {
                    return res.status(403).send({
                        message: "Access denied. You do not have permission to view documents of higher hierarchy profiles."
                    });
                }
            }
        }

        const doc = await EmployeeDocument.findOne({
            where: {
                id: docId,
                staff_id: id
            }
        });

        if (!doc) {
            return res.status(404).send({ message: "Requested document not found." });
        }

        const absolutePath = path.resolve(doc.file_path);

        if (!fs.existsSync(absolutePath)) {
            return res.status(404).send({ message: "Document file does not exist on server storage." });
        }

        res.setHeader("Content-Disposition", `attachment; filename="${doc.file_name}"`);
        res.sendFile(absolutePath);

    } catch (err) {
        console.error("Error downloading employee document:", err);
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

/**
 * Get the extended profile of the currently logged in employee
 * GET /api/onboarding/my-profile
 */
exports.getMyProfile = async (req, res) => {
    const id = req.userId; // Decrypted from JWT token

    try {
        const user = await User.findByPk(id, {
            attributes: ['staffid', 'userid', 'firstname', 'lastname', 'email', 'secondary_email', 'role', 'active', 'approving_manager_id', 'gender', 'last_login', 'abis_access', 'face_image_path', 'face_registered_at'],
            include: [
                { model: EmployeeProfile, as: 'profile_info' },
                { model: EmployeeEducation, as: 'educations' },
                { model: EmployeeExperience, as: 'experiences' },
                { model: EmployeeFamilyMember, as: 'family_members' },
                { model: EmployeeDocument, as: 'documents' }
            ]
        });

        if (!user) {
            return res.status(404).send({ message: "Employee profile not found." });
        }

        // Fallback to Passport Size Photograph document if profile_info.image_path is not uploaded
        if ((!user.profile_info || !user.profile_info.image_path) && user.documents) {
            const photoDoc = user.documents.find(d => d.document_type === 'photo');
            if (photoDoc) {
                if (!user.profile_info) {
                    user.setDataValue('profile_info', { image_path: photoDoc.file_path });
                } else {
                    user.profile_info.image_path = photoDoc.file_path;
                }
            }
        }

        const assignedLeaveCount = await db.user_leave_types.count({
            where: { user_id: user.staffid }
        });
        user.setDataValue('assigned_leave_count', assignedLeaveCount);

        res.status(200).send(user);

    } catch (err) {
        console.error("Error fetching my onboarding profile:", err);
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

/**
 * Save user password change, consent flag, and signature drawing (first-time login verification flow)
 * POST /api/onboarding/employee/complete-declaration
 */
exports.completeEmployeeDeclaration = async (req, res) => {
    const { 
        password, signature_name, onboarding_place, signature_data, consent_given,
        firstname, lastname, gender,
        birthplace, height_weight, blood_group, date_of_birth, age, has_disability, disability_details,
        marital_status, no_of_children, hobbies, nationality, religion,
        present_address, present_contact_no, permanent_address, permanent_contact_no,
        father_name, father_age, father_occupation, father_work_status,
        mother_name, mother_age, mother_occupation,
        bank_account_number, bank_ifsc_code, bank_name_address,
        educations, experiences, family_members
    } = req.body;
    const userId = req.userId; // Decrypted from JWT token

    const transaction = await db.sequelize.transaction();

    try {
        const user = await User.findByPk(userId, { transaction });
        if (!user) {
            await transaction.rollback();
            return res.status(404).send({ message: "Employee not found." });
        }

        let profile = await EmployeeProfile.findOne({ where: { staff_id: userId }, transaction });
        const hasExistingDeclaration = profile && profile.consent_given && profile.signature_path;

        // Validation is only strictly enforced if drawing a signature (finalizing declaration)
        if (signature_data && !hasExistingDeclaration) {
            if (!consent_given || consent_given === 'false') {
                await transaction.rollback();
                return res.status(400).send({ message: "Declaration and consent must be accepted." });
            }

            if (!signature_name || !onboarding_place) {
                await transaction.rollback();
                return res.status(400).send({ message: "Signature name and onboarding place are required." });
            }

            if (!date_of_birth) {
                await transaction.rollback();
                return res.status(400).send({ message: "Date of birth is required to complete the declaration." });
            }
        }

        // 1. Password change handling (optional - e.g. for existing users)
        if (password) {
            if (password.length < 6) {
                await transaction.rollback();
                return res.status(400).send({ message: "Password must be at least 6 characters long." });
            }
            const hashedPassword = bcrypt.hashSync(password, 8);
            await user.update({
                password: hashedPassword,
                is_temporary_password: false,
                last_login: new Date()
            }, { transaction });
        } else {
            await user.update({
                is_temporary_password: false,
                last_login: new Date()
            }, { transaction });
        }

        // 2. Update core user details if provided
        if (firstname || lastname || gender) {
            await user.update({
                firstname: firstname ? firstname.trim() : user.firstname,
                lastname: lastname ? lastname.trim() : user.lastname,
                gender: gender || user.gender
            }, { transaction });
        }

        // 3. Decode and save canvas drawing signature (ONLY if provided)
        let signaturePath = profile ? profile.signature_path : null;
        if (signature_data) {
            const dir = "uploads/signatures";
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            const base64Data = signature_data.replace(/^data:image\/png;base64,/, "");
            signaturePath = `${dir}/sig-${userId}-${Date.now()}.png`;
            fs.writeFileSync(signaturePath, base64Data, "base64");
        }

        // 4. Calculate age from DOB
        let calculatedAge = age ? parseInt(age) : (profile ? profile.age : null);
        if (date_of_birth) {
            const birthDate = new Date(date_of_birth);
            const today = new Date();
            let ageVal = today.getFullYear() - birthDate.getFullYear();
            const monthDiff = today.getMonth() - birthDate.getMonth();
            if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
                ageVal--;
            }
            calculatedAge = ageVal;
        }

        // 5. Update or Create Employee Profile Details
        const profileData = {
            birthplace: birthplace !== undefined ? birthplace : (profile ? profile.birthplace : null),
            height_weight: height_weight !== undefined ? height_weight : (profile ? profile.height_weight : null),
            blood_group: blood_group !== undefined ? blood_group : (profile ? profile.blood_group : null),
            date_of_birth: date_of_birth !== undefined ? (date_of_birth || null) : (profile ? profile.date_of_birth : null),
            age: calculatedAge,
            has_disability: has_disability !== undefined ? (has_disability === 'true' || has_disability === true) : (profile ? profile.has_disability : false),
            disability_details: disability_details !== undefined ? disability_details : (profile ? profile.disability_details : null),
            marital_status: marital_status !== undefined ? marital_status : (profile ? profile.marital_status : 'Single'),
            no_of_children: no_of_children !== undefined ? parseInt(no_of_children) : (profile ? profile.no_of_children : 0),
            hobbies: hobbies !== undefined ? hobbies : (profile ? profile.hobbies : null),
            nationality: nationality !== undefined ? nationality : (profile ? profile.nationality : 'Indian'),
            religion: religion !== undefined ? religion : (profile ? profile.religion : null),
            present_address: present_address !== undefined ? present_address : (profile ? profile.present_address : null),
            present_contact_no: present_contact_no !== undefined ? present_contact_no : (profile ? profile.present_contact_no : null),
            permanent_address: permanent_address !== undefined ? permanent_address : (profile ? profile.permanent_address : null),
            permanent_contact_no: permanent_contact_no !== undefined ? permanent_contact_no : (profile ? profile.permanent_contact_no : null),
            father_name: father_name !== undefined ? father_name : (profile ? profile.father_name : null),
            father_age: father_age !== undefined ? (father_age ? parseInt(father_age) : null) : (profile ? profile.father_age : null),
            father_occupation: father_occupation !== undefined ? father_occupation : (profile ? profile.father_occupation : null),
            father_work_status: father_work_status !== undefined ? father_work_status : (profile ? profile.father_work_status : 'Working'),
            mother_name: mother_name !== undefined ? mother_name : (profile ? profile.mother_name : null),
            mother_age: mother_age !== undefined ? (mother_age ? parseInt(mother_age) : null) : (profile ? profile.mother_age : null),
            mother_occupation: mother_occupation !== undefined ? mother_occupation : (profile ? profile.mother_occupation : null),
            bank_account_number: bank_account_number !== undefined ? bank_account_number : (profile ? profile.bank_account_number : null),
            bank_ifsc_code: bank_ifsc_code !== undefined ? bank_ifsc_code : (profile ? profile.bank_ifsc_code : null),
            bank_name_address: bank_name_address !== undefined ? bank_name_address : (profile ? profile.bank_name_address : null),
        };

        if (signature_data || consent_given === true || consent_given === 'true' || hasExistingDeclaration) {
            profileData.consent_given = true;
            profileData.signature_name = (signature_name && signature_name.trim()) ? signature_name.trim() : (profile ? profile.signature_name : null);
            profileData.signature_path = signaturePath || (profile ? profile.signature_path : null);
            profileData.signature_date = (profile && profile.signature_date) ? profile.signature_date : new Date();
            profileData.onboarding_place = (onboarding_place && onboarding_place.trim()) ? onboarding_place.trim() : (profile ? profile.onboarding_place : null);
            if (!profile || profile.onboarding_status === 'Pending_Candidate') {
                profileData.onboarding_status = 'Pending_HR_Approval';
            }
        }

        if (profile) {
            await profile.update(profileData, { transaction });
        } else {
            await EmployeeProfile.create({
                staff_id: userId,
                ...profileData
            }, { transaction });
        }

        // 6. Update lists (Educations, Experiences, Family Members) by replacing them
        if (educations !== undefined) {
            await EmployeeEducation.destroy({ where: { staff_id: userId }, transaction });
            const eduList = typeof educations === "string" ? JSON.parse(educations) : educations;
            if (eduList && eduList.length > 0) {
                const eduData = eduList.map(edu => ({
                    staff_id: userId,
                    qualification: edu.qualification,
                    specialization: edu.specialization || null,
                    grade: edu.grade || null,
                    university_city: edu.university_city || null,
                    year_of_completion: edu.year_of_completion ? parseInt(edu.year_of_completion) : null
                }));
                await EmployeeEducation.bulkCreate(eduData, { transaction });
            }
        }

        if (experiences !== undefined) {
            await EmployeeExperience.destroy({ where: { staff_id: userId }, transaction });
            const expList = typeof experiences === "string" ? JSON.parse(experiences) : experiences;
            if (expList && expList.length > 0) {
                const expData = expList.map(exp => ({
                    staff_id: userId,
                    post_held: exp.post_held,
                    department_function: exp.department_function || null,
                    company_name: exp.company_name,
                    city: exp.city || null,
                    tenure: exp.tenure || null,
                    reference_contact: exp.reference_contact || null
                }));
                await EmployeeExperience.bulkCreate(expData, { transaction });
            }
        }

        if (family_members !== undefined) {
            await EmployeeFamilyMember.destroy({ where: { staff_id: userId }, transaction });
            const famList = typeof family_members === "string" ? JSON.parse(family_members) : family_members;
            if (famList && famList.length > 0) {
                const famData = famList.map(fam => ({
                    staff_id: userId,
                    name: fam.name,
                    relationship: fam.relationship || "Brother",
                    work_status: fam.work_status || fam.work_occupation || null,
                    educational_status: fam.educational_status || fam.education || null,
                    marital_status: fam.marital_status || null,
                    residing_in: fam.residing_in || null
                }));
                await EmployeeFamilyMember.bulkCreate(famData, { transaction });
            }
        }

        await transaction.commit();

        // Log completion activity
        await logActivity({
            admin_id: userId,
            action: "UPDATE",
            entity: "UserOnboarding",
            entity_id: userId,
            affected_user_id: userId,
            description: `${user.firstname} ${user.lastname} completed onboarding declaration and profile audit during initial login`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({
            message: "Declaration and profile verification successfully completed!"
        });

    } catch (err) {
        console.error("Error completing profile declaration:", err);
        await transaction.rollback();
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

/**
 * Invite candidate for self-service onboarding
 * POST /api/onboarding/invite-candidate
 */
exports.inviteCandidate = async (req, res) => {
    const { firstname, lastname, gender, personal_email } = req.body;

    if (!firstname || !lastname || !gender || !personal_email) {
        return res.status(400).send({ message: "Firstname, lastname, gender, and personal email are required." });
    }

    const transaction = await db.sequelize.transaction();
    try {
        const existingUsers = await User.findAll({
            where: {
                [Op.or]: [
                    { email: personal_email },
                    { secondary_email: personal_email }
                ]
            },
            include: [{
                model: Role,
                as: 'role_info',
                attributes: ['display_name']
            }]
        });
        if (existingUsers.length > 0) {
            await transaction.rollback();
            return res.status(409).send({
                message: "A user with this personal email already exists.",
                existingUsers: existingUsers.map(user => ({
                    firstname: user.firstname,
                    lastname: user.lastname,
                    email: user.email,
                    secondary_email: user.secondary_email,
                    role: user.role_info ? user.role_info.display_name : 'No Role Assigned',
                    active: user.active === 1
                }))
            });
        }

        // Generate readable temporary password (8 characters) for employee self-service login
        const tempPassword = require('crypto').randomBytes(4).toString('hex');
        const hashedPassword = bcrypt.hashSync(tempPassword, 8);

        const user = await User.create({
            firstname,
            lastname,
            email: personal_email,
            secondary_email: personal_email,
            password: hashedPassword,
            role: null,
            approving_manager_id: null,
            gender,
            active: 1,
            is_temporary_password: true
        }, { transaction });

        const onboardingToken = require('crypto').randomBytes(32).toString('hex');

        await EmployeeProfile.create({
            staff_id: user.staffid,
            onboarding_status: 'Pending_Candidate',
            onboarding_token: onboardingToken
        }, { transaction });

        await transaction.commit();

        // Log invitation action
        await logActivity({
            admin_id: req.userId,
            action: "CREATE",
            entity: "UserOnboarding",
            entity_id: user.staffid,
            affected_user_id: user.staffid,
            description: `Invited candidate ${user.firstname} ${user.lastname} (${personal_email}) for Self-service onboarding`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Send email to candidate
        const targetEmail = personal_email;
        const appUrl = req.headers.origin || "http://localhost:5173";
        const inviteLink = `${appUrl}/candidate-onboarding?token=${onboardingToken}`;
        const emailSubject = "WorkPulse - Complete Your Onboarding Profile";
        const emailBody = `
            <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 30px; border: 1px solid #f1f5f9; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); background-color: #ffffff;">
                <div style="text-align: center; margin-bottom: 30px;">
                    <h1 style="color: #4f46e5; margin: 0; font-size: 28px; font-weight: 800; letter-spacing: -0.05em;">WorkPulse</h1>
                    <p style="color: #64748b; font-size: 14px; margin-top: 5px;">Your Employee Management & Collaboration Hub</p>
                </div>
                <div style="background-color: #faf5ff; border: 1px solid #f3e8ff; border-radius: 12px; padding: 20px; margin-bottom: 25px;">
                    <h2 style="color: #581c87; margin-top: 0; font-size: 18px; font-weight: 700;">Welcome to the Team, ${firstname}!</h2>
                    <p style="color: #6b21a8; font-size: 14px; line-height: 1.5; margin-bottom: 0;">
                        We are excited to have you onboard. You can now log into WorkPulse with your temporary credentials to fill in your personal details, sign your employment declaration, and set your permanent password.
                    </p>
                </div>
                <div style="margin-bottom: 25px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px;">
                    <h3 style="color: #1e293b; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Your Temporary Login Credentials</h3>
                    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                        <tr>
                            <td style="padding: 6px 0; color: #64748b; width: 130px; font-weight: 500;">Login Email:</td>
                            <td style="padding: 6px 0; color: #1e293b; font-weight: 600;">${personal_email}</td>
                        </tr>
                        <tr>
                            <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Temp Password:</td>
                            <td style="padding: 6px 0; color: #e11d48; font-family: monospace; font-weight: 700; font-size: 15px;">${tempPassword}</td>
                        </tr>
                    </table>
                </div>
                <div style="text-align: center; margin: 30px 0;">
                    <a href="${appUrl}/login" style="background-color: #4f46e5; color: #ffffff; padding: 14px 28px; font-weight: 700; font-size: 14px; text-decoration: none; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(79, 70, 229, 0.25); display: inline-block;">Log In & Complete Profile</a>
                </div>
                <p style="font-size: 13px; color: #64748b; text-align: center;">
                    Alternatively, you can access the direct form link: <a href="${inviteLink}" style="color: #4f46e5; font-weight: 600;">Direct Onboarding Link</a>
                </p>
                <div style="border-top: 1px solid #f1f5f9; padding-top: 20px; text-align: center; font-size: 11px; color: #94a3b8; margin-top: 25px;">
                    <p style="margin: 0;">If you have any questions or require assistance, please contact the HR Department.</p>
                    <p style="margin: 5px 0 0;">WorkPulse Security Team © ${new Date().getFullYear()}</p>
                </div>
            </div>
        `;
        
        try {
            await emailService.sendEmail(targetEmail, emailSubject, emailBody);
        } catch (emailErr) {
            console.error("Failed to send candidate invite email:", emailErr);
        }

        res.status(200).send({ message: "Invitation sent to candidate successfully." });
    } catch (err) {
        console.error("Error inviting candidate:", err);
        try {
            await transaction.rollback();
        } catch (rollbackErr) {
            // Already committed or finished
        }
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

/**
 * Get candidate profile by secure token
 * GET /api/onboarding/candidate/:token
 */
exports.getCandidateByToken = async (req, res) => {
    const { token } = req.params;
    try {
        const profile = await EmployeeProfile.findOne({
            where: { onboarding_token: token, onboarding_status: 'Pending_Candidate' },
            include: [{ model: User }]
        });

        if (!profile || !profile.user) {
            return res.status(404).send({ message: "Invalid or expired onboarding token." });
        }

        res.status(200).send({
            firstname: profile.user.firstname,
            lastname: profile.user.lastname,
            email: profile.user.email,
            secondary_email: profile.user.secondary_email,
            gender: profile.user.gender
        });
    } catch (err) {
        console.error("Error fetching candidate by token:", err);
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

/**
 * Submit candidate self-service form
 * POST /api/onboarding/candidate/:token/submit
 */
exports.submitCandidateForm = async (req, res) => {
    const { token } = req.params;
    const {
        firstname, lastname, gender,
        birthplace, height_weight, blood_group, date_of_birth, age, has_disability, disability_details,
        marital_status, no_of_children, hobbies, nationality, religion,
        present_address, present_contact_no, permanent_address, permanent_contact_no,
        father_name, father_age, father_occupation, father_work_status,
        mother_name, mother_age, mother_occupation,
        bank_account_number, bank_ifsc_code, bank_name_address,
        consent_given, signature_name, onboarding_place, signature_data,
        educations, experiences, family_members
    } = req.body;

    const transaction = await db.sequelize.transaction();
    try {
        const profile = await EmployeeProfile.findOne({
            where: { onboarding_token: token, onboarding_status: 'Pending_Candidate' },
            transaction
        });

        if (!profile) {
            await transaction.rollback();
            return res.status(404).send({ message: "Invalid or expired onboarding token." });
        }

        if (firstname !== undefined && !firstname?.trim()) {
            await transaction.rollback();
            return res.status(400).send({ message: "First name is required." });
        }
        if (lastname !== undefined && !lastname?.trim()) {
            await transaction.rollback();
            return res.status(400).send({ message: "Last name is required." });
        }
        if (gender !== undefined && !gender) {
            await transaction.rollback();
            return res.status(400).send({ message: "Gender selection is required." });
        }

        if (!consent_given || consent_given === 'false' || !signature_name || !onboarding_place || !signature_data) {
            await transaction.rollback();
            return res.status(400).send({ message: "Declaration signature and consent are required." });
        }

        const id = profile.staff_id;

        // Update the User record with potentially modified name/gender
        const user = await User.findByPk(id, { transaction });
        if (user) {
            await user.update({
                firstname: firstname ? firstname.trim() : user.firstname,
                lastname: lastname ? lastname.trim() : user.lastname,
                gender: gender || user.gender
            }, { transaction });
        }

        // Decode and save signature
        let signaturePath = null;
        if (signature_data && signature_data.startsWith("data:image/png;base64,")) {
            const dir = "uploads/signatures";
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const base64Data = signature_data.replace(/^data:image\/png;base64,/, "");
            signaturePath = `${dir}/sig-${id}-${Date.now()}.png`;
            fs.writeFileSync(signaturePath, base64Data, "base64");
        }

        // Calculate age
        let calculatedAge = age ? parseInt(age) : null;
        if (date_of_birth) {
            const birthDate = new Date(date_of_birth);
            const today = new Date();
            let ageVal = today.getFullYear() - birthDate.getFullYear();
            const monthDiff = today.getMonth() - birthDate.getMonth();
            if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) ageVal--;
            calculatedAge = ageVal;
        }

        let candidatePhotoPath = profile.image_path || null;
        if (!candidatePhotoPath && req.files && req.files.length > 0) {
            const photoFile = req.files.find(f => f.fieldname === 'doc_photo' || f.fieldname === 'photo');
            if (photoFile) {
                candidatePhotoPath = photoFile.path;
            }
        }

        await profile.update({
            birthplace, height_weight, blood_group, date_of_birth: date_of_birth || null, age: calculatedAge,
            has_disability: has_disability === 'true' || has_disability === true, disability_details,
            marital_status, no_of_children: no_of_children ? parseInt(no_of_children) : 0, hobbies, nationality, religion,
            present_address, present_contact_no, permanent_address, permanent_contact_no,
            father_name, father_age: father_age ? parseInt(father_age) : null, father_occupation, father_work_status,
            mother_name, mother_age: mother_age ? parseInt(mother_age) : null, mother_occupation,
            bank_account_number, bank_ifsc_code, bank_name_address,
            consent_given: true, signature_name, signature_path: signaturePath, signature_date: new Date(), onboarding_place,
            onboarding_status: 'Pending_HR_Approval',
            onboarding_token: null, // invalidate token
            ...(candidatePhotoPath ? { image_path: candidatePhotoPath } : {})
        }, { transaction });

        // Update arrays (educations, experiences, family_members)
        if (educations) {
            const eduList = typeof educations === "string" ? JSON.parse(educations) : educations;
            if (eduList && eduList.length > 0) {
                const eduData = eduList.map(edu => ({
                    staff_id: id, qualification: edu.qualification, specialization: edu.specialization || null,
                    grade: edu.grade || null, university_city: edu.university_city || null,
                    year_of_completion: edu.year_of_completion ? parseInt(edu.year_of_completion) : null
                }));
                await EmployeeEducation.bulkCreate(eduData, { transaction });
            }
        }
        if (experiences) {
            const expList = typeof experiences === "string" ? JSON.parse(experiences) : experiences;
            if (expList && expList.length > 0) {
                const expData = expList.map(exp => ({
                    staff_id: id, post_held: exp.post_held, department_function: exp.department_function || null,
                    company_name: exp.company_name, city: exp.city || null, tenure: exp.tenure || null
                }));
                await EmployeeExperience.bulkCreate(expData, { transaction });
            }
        }
        if (family_members) {
            const famList = typeof family_members === "string" ? JSON.parse(family_members) : family_members;
            if (famList && famList.length > 0) {
                const famData = famList.map(fam => ({
                    staff_id: id, name: fam.name, relationship: fam.relationship || "Brother",
                    work_status: fam.work_status || null, educational_status: fam.educational_status || null,
                    marital_status: fam.marital_status || null, residing_in: fam.residing_in || null
                }));
                await EmployeeFamilyMember.bulkCreate(famData, { transaction });
            }
        }

        // Upload documents
        if (req.files && req.files.length > 0) {
            const docsToCreate = req.files.map(file => {
                const docType = file.fieldname.replace(/^doc_/, "");
                return {
                    staff_id: id, document_type: docType, file_name: file.originalname,
                    file_path: file.path, file_size: file.size
                };
            });
            await EmployeeDocument.bulkCreate(docsToCreate, { transaction });
        }

        await transaction.commit();

        // Log candidate submission action
        await logActivity({
            admin_id: id,
            action: "UPDATE",
            entity: "UserOnboarding",
            entity_id: id,
            affected_user_id: id,
            description: `Candidate ${firstname} ${lastname} completed and submitted their onboarding form for HR approval`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({ message: "Profile submitted successfully for HR approval." });
    } catch (err) {
        console.error("Error submitting candidate form:", err);
        await transaction.rollback();
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

/**
 * Approve candidate onboarding
 * POST /api/onboarding/employee/:id/approve
 */
exports.approveCandidateOnboarding = async (req, res) => {
    const { id } = req.params;
    const {
        email,
        role,
        approving_manager_id,
        abis_access,
        date_of_joining,
        allocate_leaves,
        casual_leave_days,
        sick_leave_days,
        work_mode,
        hybrid_office_days,
        employment_type
    } = req.body;

    if (!email || !role || !approving_manager_id || !date_of_joining) {
        return res.status(400).send({ message: "Official email, role, reporting manager assignment, and date of joining are required." });
    }

    const roleInt = parseInt(role);
    if (isNaN(roleInt) || roleInt === 0) {
        return res.status(400).send({ message: "Invalid Role value." });
    }

    const transaction = await db.sequelize.transaction();
    try {
        const user = await User.findByPk(id, { transaction });
        const profile = await EmployeeProfile.findOne({ where: { staff_id: id }, transaction });

        if (!user || !profile) {
            await transaction.rollback();
            return res.status(404).send({ message: "Employee profile not found." });
        }

        const assignedLeaveCount = await db.user_leave_types.count({
            where: { user_id: id },
            transaction
        });
        const isAllowedToApprove =
            profile.onboarding_status === 'Pending_HR_Approval' ||
            (profile.onboarding_status !== 'Pending_Candidate' && assignedLeaveCount === 0);

        if (!isAllowedToApprove) {
            await transaction.rollback();
            return res.status(400).send({ message: "Profile is not pending HR approval." });
        }

        // Validate unique official email
        const existingUser = await User.findOne({
            where: {
                email: email,
                staffid: { [Op.ne]: id }
            }
        });
        if (existingUser) {
            await transaction.rollback();
            return res.status(409).send({ message: "Official email already exists for another user." });
        }

        // Validate the role exists
        const assignedRole = await Role.findByPk(roleInt);
        if (!assignedRole) {
            await transaction.rollback();
            return res.status(400).send({ message: "Invalid role specified." });
        }

        // Hierarchy check
        const callerUser = await User.findByPk(req.userId);
        const callerRole = callerUser ? await Role.findByPk(callerUser.role) : null;
        if (callerRole && assignedRole.hierarchy_level < callerRole.hierarchy_level) {
            await transaction.rollback();
            return res.status(403).send({
                message: "You do not have permission to assign higher hierarchy roles."
            });
        }

        // Format work mode and hybrid office days
        const selectedWorkMode = work_mode !== undefined ? normalizeWorkMode(work_mode) : normalizeWorkMode(user.work_mode);
        const selectedEmploymentType = employment_type !== undefined ? normalizeEmploymentType(employment_type) : normalizeEmploymentType(user.employment_type);
        let validHybridDays = null;
        if (selectedWorkMode === 'Hybrid') {
            const allowedDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            let rawDays = hybrid_office_days !== undefined ? hybrid_office_days : user.hybrid_office_days;
            if (typeof rawDays === 'string') {
                try {
                    rawDays = JSON.parse(rawDays);
                } catch {
                    rawDays = rawDays.split(',').map(s => s.trim());
                }
            }
            if (Array.isArray(rawDays)) {
                validHybridDays = rawDays.filter(d => allowedDays.includes(d));
            }
        }

        // Only generate random temporary password if user hasn't set their permanent password yet or reset was explicitly requested
        const shouldResetPassword = req.body.reset_password === true || user.is_temporary_password;
        let tempPassword = null;
        let passwordUpdate = {};
        if (shouldResetPassword) {
            tempPassword = require('crypto').randomBytes(4).toString('hex'); // 8 characters
            passwordUpdate = {
                password: bcrypt.hashSync(tempPassword, 8),
                is_temporary_password: true,
                last_login: null
            };
        }

        const oldPersonalEmail = user.email;
        const newSecondaryEmail = oldPersonalEmail !== email ? oldPersonalEmail : user.secondary_email;
        const prevManagerIdOnApprove = user.approving_manager_id;
        const nextManagerIdOnApprove = approving_manager_id ? parseInt(approving_manager_id) : null;

        // Update user to have credentials and assigned role
        await user.update({
            email,
            secondary_email: newSecondaryEmail,
            role: roleInt,
            approving_manager_id: nextManagerIdOnApprove,
            abis_access: abis_access === 'true' || abis_access === true,
            work_mode: selectedWorkMode,
            hybrid_office_days: validHybridDays,
            employment_type: selectedEmploymentType,
            ...passwordUpdate
        }, { transaction });

        let approvedImagePath = profile.image_path;
        if (!approvedImagePath) {
            const photoDoc = await EmployeeDocument.findOne({
                where: { staff_id: id, document_type: 'photo' },
                order: [['id', 'DESC']],
                transaction
            });
            if (photoDoc) {
                approvedImagePath = photoDoc.file_path;
            }
        }

        // Change status
        await profile.update({
            onboarding_status: 'Completed',
            date_of_joining,
            ...(approvedImagePath ? { image_path: approvedImagePath } : {})
        }, { transaction });

        // Allocate casual and sick leave if requested
        const allocatedLeavesSummary = [];
        const shouldAllocateLeaves = allocate_leaves === true || allocate_leaves === 'true';
        if (shouldAllocateLeaves) {
            const casualDays = parseInt(casual_leave_days !== undefined ? casual_leave_days : 6);
            const sickDays = parseInt(sick_leave_days !== undefined ? sick_leave_days : 6);

            // 1. Allocate Casual Leave
            if (!isNaN(casualDays) && casualDays > 0) {
                const casualLeaveType = await LeaveType.findOne({
                    where: {
                        name: { [Op.like]: '%Casual%' },
                        status: true
                    },
                    transaction
                });

                if (casualLeaveType) {
                    const existingAssignment = await UserLeaveType.findOne({
                        where: { user_id: id, leave_type_id: casualLeaveType.id },
                        transaction
                    });

                    if (existingAssignment) {
                        await existingAssignment.update({ days_allowed: casualDays }, { transaction });
                    } else {
                        await UserLeaveType.create({
                            user_id: id,
                            leave_type_id: casualLeaveType.id,
                            days_allowed: casualDays,
                            days_used: 0
                        }, { transaction });
                    }
                    allocatedLeavesSummary.push(`${casualDays} days Casual Leave`);
                }
            }

            // 2. Allocate Sick Leave
            if (!isNaN(sickDays) && sickDays > 0) {
                const sickLeaveType = await LeaveType.findOne({
                    where: {
                        name: { [Op.like]: '%Sick%' },
                        status: true
                    },
                    transaction
                });

                if (sickLeaveType) {
                    const existingAssignment = await UserLeaveType.findOne({
                        where: { user_id: id, leave_type_id: sickLeaveType.id },
                        transaction
                    });

                    if (existingAssignment) {
                        await existingAssignment.update({ days_allowed: sickDays }, { transaction });
                    } else {
                        await UserLeaveType.create({
                            user_id: id,
                            leave_type_id: sickLeaveType.id,
                            days_allowed: sickDays,
                            days_used: 0
                        }, { transaction });
                    }
                    allocatedLeavesSummary.push(`${sickDays} days Sick Leave`);
                }
            }
        }

        await transaction.commit();

        // Log approval action
        const leavesNote = allocatedLeavesSummary.length > 0 ? ` (${allocatedLeavesSummary.join(', ')} allocated)` : '';
        await logActivity({
            admin_id: req.userId,
            action: "APPROVE",
            entity: "UserOnboarding",
            entity_id: user.staffid,
            affected_user_id: user.staffid,
            description: `Approved Self-service onboarding for employee ${user.firstname} ${user.lastname}${leavesNote}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        // Send Welcome Email
        try {
            const appUrl = req.headers.origin || "http://localhost:5173";
            const emailSubject = "Welcome to WorkPulse - Complete Your Profile Activation";
            const emailBody = `
                <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 30px; border: 1px solid #f1f5f9; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); background-color: #ffffff;">
                    <div style="text-align: center; margin-bottom: 30px;">
                        <h1 style="color: #4f46e5; margin: 0; font-size: 28px; font-weight: 800; letter-spacing: -0.05em;">WorkPulse</h1>
                        <p style="color: #64748b; font-size: 14px; margin-top: 5px;">Your Employee Management & Collaboration Hub</p>
                    </div>
                    <div style="background-color: #faf5ff; border: 1px solid #f3e8ff; border-radius: 12px; padding: 20px; margin-bottom: 25px;">
                        <h2 style="color: #581c87; margin-top: 0; font-size: 18px; font-weight: 700;">Welcome to the Team, ${user.firstname}!</h2>
                        <p style="color: #6b21a8; font-size: 14px; line-height: 1.5; margin-bottom: 0;">
                            Your profile and role assignment have been finalized and approved by Human Resources.
                        </p>
                    </div>
                    <div style="margin-bottom: 25px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px;">
                        <h3 style="color: #1e293b; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Your Account Details</h3>
                        <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; width: 140px; font-weight: 500;">Official Email:</td>
                                <td style="padding: 6px 0; color: #1e293b; font-weight: 600;">${user.email}</td>
                            </tr>
                            ${tempPassword ? `
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Temp Password:</td>
                                <td style="padding: 6px 0; color: #e11d48; font-family: monospace; font-weight: 700; font-size: 15px;">${tempPassword}</td>
                            </tr>` : `
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Password:</td>
                                <td style="padding: 6px 0; color: #059669; font-weight: 600;">Your established password</td>
                            </tr>`}
                        </table>
                    </div>
                    <div style="text-align: center; margin: 35px 0;">
                        <a href="${appUrl}/login" style="background-color: #4f46e5; color: #ffffff; padding: 14px 30px; font-weight: 700; font-size: 14px; text-decoration: none; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(79, 70, 229, 0.25); display: inline-block;">Log In to WorkPulse</a>
                    </div>
                    <div style="border-top: 1px solid #f1f5f9; padding-top: 20px; text-align: center; font-size: 11px; color: #94a3b8;">
                        <p style="margin: 0;">If you have any questions or require assistance, please contact the HR Department.</p>
                        <p style="margin: 5px 0 0;">WorkPulse Security Team © ${new Date().getFullYear()}</p>
                    </div>
                </div>
            `;
            await emailService.sendEmail(user.email, emailSubject, emailBody);
            if (user.secondary_email) {
                 await emailService.sendEmail(user.secondary_email, emailSubject, emailBody);
            }
        } catch (emailErr) {
            console.error("Failed to send welcome email upon approval:", emailErr);
        }

        // Notify employee and new manager if reporting manager changed during approval
        if (nextManagerIdOnApprove && parseInt(prevManagerIdOnApprove || 0, 10) !== nextManagerIdOnApprove) {
            const { notifyManagerChange } = require("../utils/seed_manager_change_templates");
            notifyManagerChange({
                employee: user,
                oldManagerId: prevManagerIdOnApprove,
                newManagerId: nextManagerIdOnApprove,
                changedByUserId: req.userId
            });
        }

        res.status(200).send({
            message: `Profile approved successfully.${allocatedLeavesSummary.length > 0 ? ` Allocated ${allocatedLeavesSummary.join(' and ')}.` : ''} Welcome email sent.`
        });
    } catch (err) {
        console.error("Error approving candidate onboarding:", err);
        await transaction.rollback();
        res.status(500).send({ message: getErrorMessage(err) });
    }
};

exports.resendWelcomeEmail = async (req, res) => {
    try {
        const { id } = req.params;

        const user = await User.findByPk(id);
        if (!user) {
            return res.status(404).send({ message: "Employee not found." });
        }

        const profile = await EmployeeProfile.findOne({ where: { staff_id: id } });
        if (profile && profile.consent_given) {
            return res.status(400).send({ message: "Declaration is already completed. Welcome email cannot be resent." });
        }

        // Regenerate a secure random temporary password
        const tempPassword = require('crypto').randomBytes(4).toString('hex');
        const hashedPassword = bcrypt.hashSync(tempPassword, 8);

        // Update the password in database, set temporary password flag, and reset last_login to null
        await user.update({
            password: hashedPassword,
            is_temporary_password: true,
            last_login: null
        });

        // Send Welcome Email
        const appUrl = req.headers.origin || "http://localhost:5173";
        const emailSubject = "Welcome to WorkPulse - Complete Your Profile Activation";
        const emailBody = `
            <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 30px; border: 1px solid #f1f5f9; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); background-color: #ffffff;">
                <div style="text-align: center; margin-bottom: 30px;">
                    <h1 style="color: #4f46e5; margin: 0; font-size: 28px; font-weight: 800; letter-spacing: -0.05em;">WorkPulse</h1>
                    <p style="color: #64748b; font-size: 14px; margin-top: 5px;">Your Employee Management & Collaboration Hub</p>
                </div>
                <div style="background-color: #faf5ff; border: 1px solid #f3e8ff; border-radius: 12px; padding: 20px; margin-bottom: 25px;">
                    <h2 style="color: #581c87; margin-top: 0; font-size: 18px; font-weight: 700;">Welcome to the Team, ${user.firstname}!</h2>
                    <p style="color: #6b21a8; font-size: 14px; line-height: 1.5; margin-bottom: 0;">
                        Your employee profile activation details have been re-issued by Human Resources. To activate your account, please log in using the credentials below, sign the employment declaration, and set your permanent password.
                    </p>
                </div>
                <div style="margin-bottom: 25px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px;">
                    <h3 style="color: #1e293b; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-top: 0; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Your Temporary Login Credentials</h3>
                    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                        <tr>
                            <td style="padding: 6px 0; color: #64748b; width: 120px; font-weight: 500;">Primary Email:</td>
                            <td style="padding: 6px 0; color: #1e293b; font-weight: 600;">${user.email}</td>
                        </tr>
                        <tr>
                            <td style="padding: 6px 0; color: #64748b; font-weight: 500;">Temp Password:</td>
                            <td style="padding: 6px 0; color: #e11d48; font-family: monospace; font-weight: 700; font-size: 15px;">${tempPassword}</td>
                        </tr>
                    </table>
                </div>
                <div style="text-align: center; margin: 35px 0;">
                    <a href="${appUrl}/login" style="background-color: #4f46e5; color: #ffffff; padding: 14px 30px; font-weight: 700; font-size: 14px; text-decoration: none; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(79, 70, 229, 0.25); display: inline-block;">Log In & Activate Profile</a>
                </div>
                <div style="border-top: 1px solid #f1f5f9; padding-top: 20px; text-align: center; font-size: 11px; color: #94a3b8;">
                    <p style="margin: 0;">If you have any questions or require assistance, please contact the HR Department.</p>
                    <p style="margin: 5px 0 0;">WorkPulse Security Team © ${new Date().getFullYear()}</p>
                </div>
            </div>
        `;

        await emailService.sendEmail(user.email, emailSubject, emailBody);
        if (user.secondary_email) {
            await emailService.sendEmail(user.secondary_email, emailSubject, emailBody);
        }

        // Log HR activity log
        await logActivity({
            admin_id: req.userId || id,
            action: 'UPDATE',
            entity: 'UserOnboarding',
            entity_id: user.staffid,
            affected_user_id: user.staffid,
            description: `Resent welcome activation email for employee: ${user.firstname} ${user.lastname} (${user.email}).`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({ message: "Welcome email resent successfully with new temporary password." });
    } catch (err) {
        console.error("Error resending welcome email:", err);
        res.status(500).send({ message: err.message || "An error occurred while resending welcome email." });
    }
};

/**
 * Check if a primary email is already assigned to an existing employee
 * GET /api/onboarding/check-email?email=...&excludeId=...
 */
exports.checkEmailAvailability = async (req, res) => {
    try {
        const rawEmail = (req.query.email || '').trim();
        const excludeId = req.query.excludeId ? parseInt(req.query.excludeId, 10) : null;

        if (!rawEmail) {
            return res.status(200).send({ available: true });
        }

        const whereClause = {
            [Op.and]: [
                db.sequelize.where(
                    db.sequelize.fn('LOWER', db.sequelize.col('email')),
                    rawEmail.toLowerCase()
                )
            ]
        };

        if (excludeId && !isNaN(excludeId)) {
            whereClause[Op.and].push({ staffid: { [Op.ne]: excludeId } });
        }

        const existingUser = await User.findOne({
            where: whereClause,
            attributes: ['staffid', 'firstname', 'lastname', 'email', 'active', 'role']
        });

        if (!existingUser) {
            return res.status(200).send({ available: true });
        }

        const userRole = existingUser.role ? await Role.findByPk(existingUser.role, { attributes: ['display_name', 'name'] }) : null;

        return res.status(200).send({
            available: false,
            existingUser: {
                staffid: existingUser.staffid,
                firstname: existingUser.firstname,
                lastname: existingUser.lastname,
                email: existingUser.email,
                active: existingUser.active,
                role_name: userRole ? (userRole.display_name || userRole.name) : null
            }
        });
    } catch (err) {
        console.error("Error checking email availability:", err);
        return res.status(500).send({ message: err.message || "Error checking email availability." });
    }
};
