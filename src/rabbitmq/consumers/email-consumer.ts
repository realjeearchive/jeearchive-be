import { INotificationService } from "../../interfaces/notificationInterface";
import { NotificationBuilder } from "../../interfaces/notificationBuilder";
import { notificationRepositories } from "../../repositories/notifications.db";
import { notificationInbox } from "../../services/notificationInbox";
import { supportService } from "../../services/supportService";
import { NotificationTypes, SendingPerson } from "@prisma/client";
import { MqClient, startConsumer } from "../consumerRunner";

export class EmailConsumer {
  constructor(
    private readonly rabbitMQ: MqClient,
    private readonly emailService: INotificationService,
  ) {}

  async start() {
    await startConsumer<any>(this.rabbitMQ, {
      name: "EmailConsumer",
      queue: "email_queue",
      handler: async (data, ctx) => {
        const rawMessage = data.message ? data.message : data;
        if (!rawMessage.toEmail && !rawMessage.toPhone) {
          console.warn("⚠️ Invalid email message format, dropping it");
          return;
        }

        // Build the message
        const message = new NotificationBuilder().fromJSON(data).build();

        // 1. Send the email first. Marked as a step so a retry caused by
        //    the DB write below doesn't send the same email again.
        await ctx.step("sent", () => this.emailService.send(message));

        // ==========================================
        // TYPE GUARDS & DESERIALIZATION
        // ==========================================
        // Helper to check if a string is valid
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
          // (copied into consts: the type guards above don't narrow inside the closure)
          const studentId: string = message.studentId;
          const content: string = message.content;
          const subject: string = message.subject;
          // Only messages queued by an API version from before Dec 2026
          // carry a studentId: now the API saves the notification / support
          // message itself before queuing the email.
          if (incomingFrom === SendingPerson.User) {
            await ctx.step("stored", () => supportService.storeFromQueue({
              studentId, subject, content, type: incomingType as NotificationTypes,
            }));
          } else {
            await ctx.step("stored", async () => {
              await notificationRepositories.addingNotifications(
                studentId,
                incomingTo as SendingPerson,
                incomingFrom as SendingPerson,
                content,
                subject,
                new Date(),
                ["Email"],
                incomingType as NotificationTypes
              );
              await notificationInbox.studentChanged(studentId);
            });
          }

          console.log("Worker successfully saved to database.");
        } else {
          console.error(" Worker DB Storage skipped. Data mismatch for type:", incomingType);
        }
      },
    });
  }
}
