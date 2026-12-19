import { PrismaClient, UserType } from "@prisma/client";

// No `type`: sign-ups are always Students (step 2.1). Developers are
// promoted only with src/scripts/developers.ts.
export interface userSignInputDetails {
    name : string , 
    email : string , 
    password : string 
}


export type userDetails = any ;