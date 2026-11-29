export function createPostgresTrigramMatcher(lower: readonly (readonly [number,number])[], words: readonly (readonly [number,number])[]): {
 assertPostgresMatchText(value:string):void;
 postgresIsAlnum(value:number):boolean;
 postgresLower(value:string):string;
 postgresTrigrams(value:string):string[];
 postgresTrigramSimilarity(a:readonly string[],b:readonly string[]):number;
 postgresSimilarity(a:string,b:string):number;
 postgresIlikeGlob(value:string):string;
};
