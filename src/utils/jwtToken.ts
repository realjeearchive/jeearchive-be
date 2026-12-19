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


// verify json web token: returns the payload, throws on any JWT problem
// (step 2.6; it used to return the error object).
function verifyAccessToken(token: string) {
    return decodeAccessToken(token);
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

// Returns the payload; throws on any JWT problem (step 2.6).
export async function verifiyingRefeshToken(token : string): Promise<jwt.JwtPayload & Partial<jwtPayloadRefershToken>> {
    const decoded = jwt.verify(token, jwtConfigRefershToken.secret_key, {
        algorithms: [jwtConfigRefershToken.algorithm],
    });
    if (!decoded || typeof decoded === "string") {
        throw new jwt.JsonWebTokenError("Invalid token payload");
    }
    return decoded as jwt.JwtPayload & Partial<jwtPayloadRefershToken>;
}


export {
    generateAccessToken , 
    verifyAccessToken
}
