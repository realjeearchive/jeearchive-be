import { emailAddingProducer } from "../rabbitmq/producers/emailAdding-producer";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";

// Plain-format check, enough to keep junk out of the queue and the Email
// table (plan step 2.5).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export function normaliseEmail(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const email = raw.trim().toLowerCase();
    return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

class EmailController {
    constructor() {

    }


    public addEmail = async (req :any , res : any ) => {

        const email = normaliseEmail(req.body?.email);
        if (!email) {
            return res.status(400).json(new ApiError("Please enter a valid email address", 400));
        }
        try {
           const addEmail = await emailAddingProducer.add(email) ;   
           res.status(200).json(
            new ApiResponse(
                "Email is Added SucessFully"
            )
           )
        }
        catch(err : any){
           
           res.status(500).json(
            new ApiError(
                "Email is Already Added" , 
                err 
            )
           )
        }
    }


}


export const emailController = new EmailController() ; 