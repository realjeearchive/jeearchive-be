import jwt from "jsonwebtoken"

import { jwtPayloadAccessToken , jwtPayloadRefershToken } from "../types/jwt.types";
import { jwtConfigAccessToken, jwtConfigRefershToken } from "../config/jwt";





// give the json web token 
function generateAccessToken(payload : jwtPayloadAccessToken){
    const options: jwt.SignOptions = {
        expiresIn: jwtConfigAccessToken.expiry_time,
        algorithm: jwtConfigAccessToken.algorithm
    };
    
    return jwt.sign(payload, jwtConfigAccessToken.secret_key, options);
    
}


// verify json web token 
// Note: returns the error instead of throwing (callers check `.id`); 2.6
// changes that. The auth middleware uses decodeAccessToken below.
function verifyAccessToken(token: string)  {
    try {
        return decodeAccessToken(token);
    } catch (err: any) {
        return err;
    }
}

/**
 * Verifies an access token and returns its payload; throws on any JWT
 * problem (bad signature, expired, wrong algorithm, malformed).
 * The algorithm is pinned so a token can't pick its own (step 1.6).
 */
export function decodeAccessToken(token: string): jwt.JwtPayload & Partial<jwtPayloadAccessToken> {
    const decoded = jwt.verify(token, jwtConfigAccessToken.secret_key, {
        algorithms: [jwtConfigAccessToken.algorithm],
    });
    if (!decoded || typeof decoded === "string") {
        throw new jwt.JsonWebTokenError("Invalid token payload");
    }
    return decoded as jwt.JwtPayload & Partial<jwtPayloadAccessToken>;
}
 


// generating the refersh token 
export function generateRefershToken(payload : jwtPayloadRefershToken , expireTime : any){
     const options: jwt.SignOptions = {
        expiresIn: expireTime , 
        algorithm: jwtConfigRefershToken.algorithm
    };
    
    return jwt.sign(payload, jwtConfigRefershToken.secret_key, options);
    
}


// verifying the refersh token 

export async function verifiyingRefeshToken(token : string){
    try {
        const decoded = jwt.verify(token, jwtConfigRefershToken.secret_key, {
            algorithms: [jwtConfigRefershToken.algorithm],
        });
        return decoded;
    } catch (err: any) {
        return err;
    }
}


export {
    generateAccessToken , 
    verifyAccessToken
}
