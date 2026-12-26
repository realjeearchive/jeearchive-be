export interface imageConverting {
    exam : string ;
    id : string ; 
    content : string ; 
    type : string;
    /**
     * Admin upload (fix U6): throw ImageUploadError on the first image that
     * can't be fetched or stored, instead of skipping it. Off for the old
     * routes, which keep today's behaviour.
     */
    strict? : boolean;
}

