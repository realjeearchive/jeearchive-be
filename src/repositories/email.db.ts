import { PrismaClient } from "@prisma/client";
import { database } from "../lib/database";

class Email {

    private db: PrismaClient
    constructor(database: PrismaClient) {
        this.db = database;
    }


    async adding(email: string) {
        try {
            await this.db.email.upsert({
                where: { email: email },
                update: {},
                create: { email: email }
            });
        }
        catch (err: any) {
            throw err;
        }
    }



    // The announcement job run on every API start (sendingEmail) was removed in
    // step 3.5: it never sent anything but marked every pending row as sent.
}


export const emailRepositories = new Email(database); 