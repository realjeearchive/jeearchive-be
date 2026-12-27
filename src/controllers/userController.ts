import { Category, Class, Gender, PrismaClient } from "@prisma/client";
import { database } from "../lib/database";
import ApiError from "../utils/ApiError";
import { user } from "../repositories/user.db";
import ApiResponse from "../utils/ApiResponse";
import { compare } from "bcrypt";
import { encryptPayload } from "../utils/encryption";
import { isUniqueViolation } from "../utils/dbErrors";
class UserController {

   
    constructor() {
       
    }


    public stageNumber = async(req : any , res : any) => {
        try {
           const studentId = req.user ; 

           let stageNumber = await user.stageNumber(studentId) ; 
           stageNumber = stageNumber + 1 ; 
           return res.status(200).json(
            new ApiResponse(
                `Student Is At The Stage ${stageNumber}`,
                encryptPayload( stageNumber)
            )
           )
        }

        catch(err : any){
            // Used to return the error without answering, so the request hung (2.7).
            return res.status(500).json(
                new ApiError("Error in getting the stage number")
            )
        }
    }


    public stage1 = async (req: any, res: any) => {
        try {
            const { className } = req.body;
            const studentId = req.user ; 
            if (!Object.values(Class).includes(className)) {
                return res.status(400).json(
                    new ApiError("Invalid Class Name")
                )
            }

            await user.stage1(className , studentId) ; 
            return res.status(200).json(
            new ApiResponse("Data Is Updated") 
           )
            


        }
        catch (err: any) {
            return res.status(404).json(
                new ApiError(
                    "Error Comming During the Stage 1 Submission",
                    err
                )
            )
        }
    }


    public stage2 = async (req : any , res : any) => {
        try {
          const {category , gender} = req.body ;
          const studentId = req.user ; 
          if(!Object.values(Category).includes(category)){
            return res.status(400).json(
                new ApiError("Invalid Category") 
            )
          }

          if(!Object.values(Gender).includes(gender)){
            return res.status(400).json(
                new ApiError(
                    "Invalid Gender"
                )
            )
          }


        await user.stage2(gender , category , studentId) ; 
        return res.status(200).json(
            new ApiResponse("Data Is Updated") 
           )

        }
        catch(err : any){
            return res.status(404).json(
                new ApiError(
                    "Error Comming During the Stage 2 Submission",
                    err
                )
            )
        }
    }




    public stage3 = async(req : any , res : any) => {
        try {
           const {countryCode , mobileNumber} = req.body ; 
             const studentId = req.user ; 
           await user.stage3(countryCode , mobileNumber , studentId ) ;

           return res.status(200).json(
            new ApiResponse("Data Is Updated") 
           )
        }
        catch(err : any){
            // studentProfile.phone is unique: say so plainly instead of a
            // vague error the student can't act on.
            if (isUniqueViolation(err)) {
                return res.status(409).json(
                    new ApiError(
                        "This mobile number is already linked to another account. Please use a different number."
                    )
                )
            }
            return res.status(404).json(
                new ApiError(
                    "Error Comming During the Stage 3 Submission",
                    err
                )
            )
        }
    }
    


    public studentProfile = async(req : any , res : any) => {
        try {
           const studentId = req.user ; 
           const finalData = await user.studentProfile(studentId) ; 

           return res.status(200).json(
            new ApiResponse(
                "Student Profile Data" , 
                encryptPayload(finalData) 
            )
           )
        }
        catch(err : any){
            console.error(err) ; 
            return res.status(404).json(
               new ApiError(
                "Student profile not found. Please complete your profile setup" , err )
            )
        }
    }
    
    

    public updateData = async (req : any , res : any) => {
        try {
           const {name ,  className , category , countryCode , mobileNumber , gender} = req.body ; 
           
           const studentId = req.user ; 
        if (!Object.values(Class).includes(className)) {
                return res.status(400).json(
                    new ApiError("Invalid Class Name")
                )
            }

             if(!Object.values(Category).includes(category)){
            return res.status(400).json(
                new ApiError("Invalid Category") 
            )
          }

          if(!Object.values(Gender).includes(gender)){
            return res.status(400).json(
                new ApiError(
                    "Invalid Gender"
                )
            )
          }


          await user.updateStudent(studentId , className , gender , category , name , countryCode , mobileNumber) ; 

          return res.status(200).json(
            new ApiResponse(
                "Your Profile is Updated" 
            )
          )

        }
        catch(err : any){
            return res.status(400).json(
                new ApiError(
                    "Error in updating the Student Profile",
                    err 
                ) 
            )
        }
    }




};


export const userController = new UserController();  