import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {it,expect} from "vitest";
import {boot} from "../src/boot.js";
import {createModels,fauxAssistantMessage,fauxProvider} from "@earendil-works/pi-ai";

it("boots Instinct and completes a team order through dashboard handlers",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"company-"));
 const faux=fauxProvider({provider:"faux",models:[{id:"demo",cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
 const models=createModels();models.setProvider(faux.provider);
 faux.setResponses(['{"plan":{"content":"write"}}',"work",'{"pass":true,"notes":"good"}',"customer","digest"].map(x=>fauxAssistantMessage(x)));
 const app=await boot({INSTINCT_WEB:"1",INSTINCT_NO_LOGIN:"1",INSTINCT_DATA_DIR:dir,INSTINCT_COMPUTER:"none",INSTINCT_PROVIDERS_URL:"off",INSTINCT_THINKER:"off",INSTINCT_MODEL:"openai/gpt-6-luna",OPENAI_API_KEY:"test",INSTINCT_OWNER_NAME:"Local",INSTINCT_SKILLS_DIR:join(dir,"none")},
 {streamFn:((_m:any,c:any,o:any)=>models.streamSimple(faux.getModel("demo")!,c,o)) as any,logger:()=>{}});
 async function call(path:string,body?:unknown){
   const req=Object.assign(Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]),{url:"/api/"+path,method:body?"POST":"GET",headers:{"x-instinct-web":"1"},socket:{}});
   let status=0,result:any;
   await app.web!.handle(req as any,{writeHead:(n:number)=>{status=n;},end:(s:string)=>{result=JSON.parse(s);}} as any);
   expect(status).toBe(200);return result;
 }
 try{
   const project=(await call("state")).projects[0].id;
   await call("company",{op:"new",project,text:"write a headline"});
   await expect.poll(async()=> (await call("company?project="+project)).orders[0].state,{timeout:5000}).toBe("review");
   expect((await call("company?project="+project)).orders[0].draft).toBe("customer");
 }finally{await app.close();rmSync(dir,{recursive:true,force:true});}
},15000);
