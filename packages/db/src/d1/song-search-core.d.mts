export const SONG_SEARCH_POSTING_BUDGET:number;
export const SONG_SEARCH_MAX_BYTES:number;
export const SONG_SEARCH_COMMAND_BYTES:number;
export const songSearchVerificationSql:string;
export const songSearchImportVerificationSql:string;
export interface SongSearchPlan {payload:string;statements:{sql:string;params:(string|number)[]}[];requestBytes:number;tokenCount:number;documents:number;}
export function prepareSongSearchWithTokenizer(entries:{id:string;title:string}[],tokenize:(value:string)=>string[]):SongSearchPlan;
export interface SongSearchOptions {textProfile:string;similarityThreshold:number;postingBudget?:number;}
export function songSearchQuery(options:SongSearchOptions & {tokens:string[];limit:number}):{sql:string;params:(string|number)[]};
