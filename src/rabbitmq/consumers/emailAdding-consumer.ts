import { emailRepositories } from "../../repositories/email.db";
import { MqClient, startConsumer } from "../consumerRunner";

export class EmailAddingConsumer {
  constructor(private readonly connection: MqClient) {}

  async start() {
    await startConsumer<string>(this.connection, {
      name: "EmailAddingConsumer",
      queue: "emailAdding_queue",
      handler: async (data) => {
        await emailRepositories.adding(data);
        console.log("Email added");
      },
    });
  }
}
