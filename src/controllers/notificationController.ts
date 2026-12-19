import { NotificationTypes, SendingPerson } from "@prisma/client";
import { NotificationBuilder } from "../interfaces/notificationBuilder";
import { INotificationService, NotificationMessage } from "../interfaces/notificationInterface";
import { emailProducer } from "../rabbitmq/producers/email-producer";
import { user } from "../repositories/user.db";
import { emailService } from "../services/brevoService";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { notificationRepositories } from "../repositories/notifications.db";
import { encryptPayload } from "../utils/encryption";
import { broadcastService } from "../services/broadcastService";



const technicalEmail: string = 'techjeearchive@gmail.com';


class NotificationController {

    private emailInstance: INotificationService;
    constructor(emailInstance: INotificationService) {
        this.emailInstance = emailInstance;
    }



    // sending the Notification Through The Email To Particular User 
    public sendingEmailParticularUser = async (req: any, res: any) => {
        try {
            const { to, subject, content, student_Id, type } = req.body;

            const message: NotificationMessage = (new NotificationBuilder())
                .setToEmail(to)
                .setSubject(subject)
                .setContent(content)
                .setType(type)
                .setTo(SendingPerson.User)
                .setFrom(SendingPerson.Developer)
                .setStudentId(student_Id)
                .build();

            await this.emailInstance.send(message);
            const isValidString = (val: any): val is string =>
                typeof val === "string" && val.trim().length > 0;

            // Extract the string values RabbitMQ gave us
            const incomingTo = message.to as string;
            const incomingFrom = message.from as string;
            const incomingType = message.type as string;

            // Verify if those strings actually match your Prisma Enums
            const isToValid = Object.values(SendingPerson).includes(incomingTo as SendingPerson);
            const isFromValid = Object.values(SendingPerson).includes(incomingFrom as SendingPerson);
            const isTypeValid = Object.values(NotificationTypes).includes(incomingType as NotificationTypes);

            // 2. Validate and Save to Database
            if (
                isValidString(message.studentId) &&
                isValidString(message.content) &&
                isValidString(message.subject) &&
                isToValid &&
                isFromValid &&
                isTypeValid
            ) {
                console.log("Worker Validation passed. Offloading DB write...");

                // Safely cast the strings back to Enums for Prisma
                await notificationRepositories.addingNotifications(
                    message.studentId,
                    incomingTo as SendingPerson,
                    incomingFrom as SendingPerson,
                    message.content,
                    message.subject,
                    new Date(),
                    ["Email"],
                    incomingType as NotificationTypes
                );

                console.log("Worker successfully saved to database.");
            } else {
                console.error(" Worker DB Storage skipped. Data mismatch:", {
                    to: incomingTo, from: incomingFrom, type: incomingType
                });
            }

           
            return res.status(200).json(
                new ApiResponse(
                    "Message is Sended"
                )
            )
        }
        catch (err: any) {
            return res.status(500).json(
                new ApiError(
                    "Message is Not Sended",
                    err
                )
            )
        }
    }

    // Announcement to all students (step 3.6): stores one broadcast row and
    // returns 202. The email worker sends the emails under a daily cap.
    public sendingEmailToAllUser = async (req: any, res: any) => {
        try {
            const { subject, content } = req.body ?? {};
            const type = req.body?.type ?? NotificationTypes.Announcement;
            const sendEmail = req.body?.sendEmail !== false;
            if (typeof subject !== "string" || !subject.trim() || subject.length > 255) {
                return res.status(400).json(new ApiError("subject is required (max 255 characters)", 400));
            }
            if (typeof content !== "string" || !content.trim() || content.length > 100_000) {
                return res.status(400).json(new ApiError("content is required (max 100,000 characters)", 400));
            }
            if (!Object.values(NotificationTypes).includes(type)) {
                return res.status(400).json(new ApiError("Invalid notification type", 400));
            }

            const broadcast = await broadcastService.create({
                subject: subject.trim(), content, type, sendEmail, createdBy: req.user,
            });
            return res.status(202).json(
                new ApiResponse(
                    sendEmail
                        ? "Announcement saved. Emails are sent in the background (see GET /api/notification/broadcasts)."
                        : "Announcement saved (no email).",
                    broadcast,
                ),
            );
        } catch (err: any) {
            return res.status(500).json(new ApiError("Announcement not saved", err));
        }
    }

    // Developer view of announcements and their email progress.
    public listBroadcasts = async (_req: any, res: any) => {
        try {
            return res.status(200).json(new ApiResponse("Announcements", await broadcastService.list()));
        } catch (err: any) {
            return res.status(500).json(new ApiError("Error listing announcements", err));
        }
    }



    public emailToSupport = async (req: any, res: any) => {
        try {
            const { content, type } = req.body;
            const userId = req.user;

            // 1. Fetch user details
            const detailsOfUser = await user.userDetailsThroughStudentId(userId);

            // 2. Validate the incoming 'type' against your NotificationTypes enum/object
            // Check if the provided 'type' exists in your NotificationTypes values
            const isValidType = Object.values(NotificationTypes).includes(type);

            if (!isValidType) {
                return res.status(400).json(new ApiError("Invalid notification type provided"));
            }

            const userSubject = `Technical Glitch From The User ${detailsOfUser.allTheUserDetails?.name} having student Id ${detailsOfUser.studentDetails?.id} and email ${detailsOfUser.allTheUserDetails?.email}`;

            // 3. Build the payload
            const payload: NotificationMessage = (new NotificationBuilder())
                .setToEmail(technicalEmail)
                .setFrom(SendingPerson.User)
                .setTo(SendingPerson.Developer)
                .setStudentId(detailsOfUser.studentDetails?.id)
                .setSubject(userSubject)
                .setContent(content)
                .setType(type) // Pass the validated type directly
                .build();

            // 4. Send and respond
            await emailProducer.send(payload);

            return res.status(200).json(
                new ApiResponse("Email Sent Successfully")
            );


        }
        catch (err: any) {
            return res.status(500).json(
                new ApiError(
                    "Email Is Not Sended",
                    err
                )
            )
        }
    }


    public getEmailsOfUser = async (req: any, res: any) => {
        try {
            const studentId = req.user;
            // Own notifications + announcements to everyone (step 3.6), newest first.
            const [own, broadcasts] = await Promise.all([
                notificationRepositories.gettingAllTheNotificationsForUser(studentId),
                broadcastService.forStudent(studentId),
            ]);
            const allNotificationsOfUser = [...own, ...broadcasts].sort(
                (a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
            );
            return res.status(200).json(
                new ApiResponse(
                    "User All Notifications",
                    encryptPayload(allNotificationsOfUser)
                )
            )
        }
        catch (err: any) {
            return res.status(500).json(
                new ApiError(
                    "Error in getting the Email For The User",
                    err
                )
            )
        }
    }


    public gettingEmailFromTheAllTheUser = async (req: any, res: any) => {
        try {
            const allNotifications = await notificationRepositories.gettingAllTheNotificationsWithUserData();
            return res.status(200).json(
                new ApiResponse(
                    "All Notifications From The User's",
                    allNotifications
                )
            )
        }
        catch (err: any) {
            return res.status(500).json(
                new ApiError(
                    "Error in getting the Email For All The User By Developer",
                    err
                )
            )
        }
    }


    public gettingEmailFromTheParticularUser = async (req: any, res: any) => {
        try {
            const { studentId } = req.body;
            const allNotifications = await notificationRepositories.gettingAllTheComingNotificationsFromUser(studentId);
            return res.status(200).json(
                new ApiResponse(
                    `All Notifications From Particular  User having studentId - ${studentId}`,
                    allNotifications
                )
            )
        }
        catch (err: any) {
            return res.status(500).json(
                new ApiError(
                    "Error in getting the Email For Particular  User By Developer",
                    err
                )
            )
        }
    }


}


export const notificationController = new NotificationController(emailService)