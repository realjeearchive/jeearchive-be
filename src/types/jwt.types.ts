export interface jwtPayloadAccessToken {
    id : string,
    email : string , 
    name : string ,
    type : string ,
    // studentProfile.id for Student users (step 1.6). Lets the auth
    // middleware skip the DB. Missing in tokens issued before 1.6.
    sid? : string,
    // Admin tokens only: issued by the admin login after the 2-step code.
    mfa? : boolean
}


export interface jwtPayloadRefershToken {
    id : string 
}
