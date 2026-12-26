import { PrismaClient } from "@prisma/client";
import { bannerData } from "../types/banner.types";
import { database } from "../lib/database";
 
// Step 4.4: every page load asks for the banner. Keep it 60 s per process;
// admin changes clear it here at once (other processes within 60 s).
const BANNER_CACHE_MS = 60_000;

class Banner {
    private db : PrismaClient ; 
    private cached: { rows: any[]; at: number } | null = null;
    
    constructor(database : PrismaClient){
        this.db = database ; 
    }
    
    
    /** After the admin changes the banner (other processes catch up within 60 s). */
    clearCache() {
        this.cached = null;
    }

    async currentBannerStatus(){
        try {
          const now = Date.now();
          if (this.cached && now - this.cached.at < BANNER_CACHE_MS) return this.cached.rows;
          const checkingBannerCondition = await this.db.banner.findMany() ; 
          this.cached = { rows: checkingBannerCondition, at: now };

          return checkingBannerCondition ; 
        }
        catch(err : any){
            throw err ; 
        }
    }

   

    // once the data entry is created then it remains same for every time 
   async creatingAndUpdatingBanner(inputData: bannerData) { 
    this.cached = null; // step 4.4
    try {
        
        const bannerList = await this.db.banner.findMany() ; 
        let existingBanner;
        for(let i = 0 ; i<bannerList.length ; i++){
            if(bannerList[i].id == inputData.id){
               existingBanner = bannerList[i] ; 
               break;
            }
        }
        if(!existingBanner && bannerList.length != 0){
            throw "There was another banner in the list , please delete that first" 
        }
        else if (!existingBanner && bannerList.length === 0) {
            await this.db.banner.create({ 
                data: {
                    isbanner: inputData.isBanner, 
                    startTime: inputData.startTime ?? new Date(), 
                    endTime: inputData.endTime ?? new Date(), 
                    reason: inputData.reason,
                    type: inputData.type
                }
            });
        }
        else {
            await this.db.banner.update({
                where : {
                    id : inputData.id 
                }
                , 
                data : {
                     isbanner: inputData.isBanner, 
                startTime: inputData.startTime, 
                endTime: inputData.endTime, 
                reason: inputData.reason,
                type: inputData.type
                }
            })
        }
    }   
    catch(err: any) {
        console.error("Failed to create banner:", err);
        throw err;
    } 
    finally {
        this.cached = null; // after the write too: a read in between may have cached old rows
    }
}



async gettingAllBannerInDb(){
    try {
       const allBannerData = await this.db.banner.findMany() ; 

       return allBannerData ;
    }
    catch(err : any){
        throw err ; 
    }
}

async deletingBanner(id : string){
    try {
       await this.db.banner.delete({
        where : {
            id : id
        }
       }) ; 
       this.cached = null; // step 4.4
    }
    catch(err){
        throw err ; 
    }
}
  



} ;


export const bannerDB = new Banner(database) ; 