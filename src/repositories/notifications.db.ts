import { NotificationTypes, Prisma, PrismaClient, SendingPerson } from "@prisma/client";
import { database } from "../lib/database";

// The bell's reads/writes are in services/notificationInbox.ts, sending in
// services/notificationSender.ts, support messages in services/supportService.ts.
class Notification {
    private db: PrismaClient;

    constructor(database: PrismaClient) {
        this.db = database;
    }

    // A notification for one student, from an email message that carried a
    // studentId (email worker; only messages queued by older API versions).
    async addingNotifications(
        studentId: string,
        to: SendingPerson,
        from: SendingPerson,
        content: string,
        subject: string,
        created_at: Date,
        sendingMedium: Prisma.InputJsonValue,
        type: NotificationTypes
    ) {
        return this.db.userNotifications.create({
            data: { studentId, to, from, content, subject, created_at, sendingMedium, type },
            select: { id: true },
        });
    }
}

export const notificationRepositories = new Notification(database);
