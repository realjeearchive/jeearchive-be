class RateLimiter {
    constructor(totalRequest  , totalTimeLast  ){
        this.totalRequest = totalRequest ; 
        this.totalTimeLast = totalTimeLast * 1000 ; 

        this.users = new Map() ; 
    }


    allowRequest(userId){
        const now = Date.now() ;

        if(!this.users.has(userId)){
            this.users.set(userId , []) ; 
        }

        const req = this.users.get(userId) ; 

        while (req.length && (now - req[0]) >= this.totalTimeLast){
            req.shift() ;
        }


        if(req.length < this.totalRequest){
            req.push(now) ; 

            return true ; 
        }

        return false ; 
    }
}



const r1 = new RateLimiter(3 , 10) ; 
console.log(r1.allowRequest(101)) ; 
console.log(r1.allowRequest(101)) ; 
console.log(r1.allowRequest(101)) ; 
console.log(r1.allowRequest(101)) ; 

