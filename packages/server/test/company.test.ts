import {DatabaseSync} from "node:sqlite";
import {describe,it,expect} from "vitest";
import {Company} from "../src/web/company.js";

function setup(replies:string[]=[],fail=false){
 const db=new DatabaseSync(":memory:"), sent:string[]=[],calls:string[]=[],updates:string[]=[],runs:string[]=[];
 const opt={
   project:(id:string)=>["cut","drvo"].includes(id)?{businessId:id,name:id,goal:"brief"}:undefined,
   models:()=>["gemini","claude"],
   ask:async(spec:string,_system:string,input:string)=>{calls.push(spec+input);return replies.shift()!;},
   task:()=>undefined,
   announce:(_p:string,_id:string,text:string)=>updates.push(text),
   dispatch:(_p:string,text:string)=>{runs.push(text);return "task-1";},
   send:async(phone:string,text:string)=>{sent.push(phone+text);if(fail)throw Error();}
 };
 const team=new Company(db,opt);
 const cmd=(op:string,params={})=>team.command({op,project:"cut",...params});
 const current=()=>team.list("cut").orders[0]!;
 const run=async()=>{for(let i=0;i<12&&await team.step();i++);};
 return {db,team,cmd,current,run,sent,calls,runs,updates,opt};
}
const phone="+201000000000";
const plan='{"plan":{"marketing":"plan","content":"write"}}';
const pass='{"pass":true,"notes":"ok"}';
const happy=[plan,"campaign","final copy",pass,"delivery","digest"];
describe("team",()=>{
 it("pins an approved revision, rejects out-of-scope files and never sends after load failure",async()=>{
   const h=setup([...happy]);let available=false;const documents:string[]=[];
   Object.assign(h.opt,{
     files:(p:string)=>p==="cut"?[{asset:"a",revision:"v1",label:"CUT"}]:[],
     load:async(_p:string,f:{revision:string})=>{
       if(!available||f.revision!=="v1")throw Error("changed");
       return {document:Buffer.from("v1"),fileName:"cut.pdf",mimetype:"application/pdf"};
     },
     send:async(_to:string,_text:string,file:{document:Buffer})=>documents.push(file.document.toString())
   });
   await h.cmd("bind",{phone});h.team.inbound(phone,"a","request");
   await h.cmd("start",h.current());await h.run();
   await expect(h.cmd("approve",{...h.current(),text:"ok",revisionId:"foreign"})).rejects.toThrow();
   await h.cmd("approve",{...h.current(),text:"ok",revisionId:"v1"});
   await expect(h.cmd("send",{...h.current(),text:"ok"})).rejects.toThrow();
   expect(documents).toEqual([]);available=true;
   await h.cmd("send",{...h.current(),text:"ok",revisionId:"foreign"});
   expect(documents).toEqual(["v1"]);h.team.stop();h.db.close();
 });
 it("delegates and shares results then dispatches only explicit owner instructions", async()=>{
   const h=setup([...happy]);await h.cmd("route",{role:"content",spec:"claude"});
   await h.cmd("new",{text:"brief"});await h.run();
   expect(h.calls[2]).toContain("campaign");expect(h.calls[2]).toMatch(/^claude/);
   expect(h.updates).toEqual(["digest"]);expect(h.current().state).toBe("review");expect(h.sent).toEqual([]);
   await h.cmd("approve",{...h.current(),text:"delivery"});
   const params={...h.current(),text:"owner spec"};await h.cmd("dispatch",params);
   await expect(h.cmd("dispatch",params)).rejects.toThrow();expect(h.runs).toEqual(["owner spec"]);
   h.team.stop();h.db.close();
 });
 it("supports customer edits, deduplicates inbound and outbound and isolates projects",async()=>{
   const h=setup([...happy]);await h.cmd("bind",{phone});
   expect(h.team.inbound("+201222222222","0","hello")).toBe(false);
   for(let i=0;i<2;i++)expect(h.team.inbound(phone,"1","request")).toBe(true);
   expect(h.team.list("cut").orders.length).toBe(1);expect(h.team.list("drvo").orders).toEqual([]);
   await h.run();expect(h.calls).toEqual([]);
   await expect(h.cmd("start",{...h.current(),project:"drvo"})).rejects.toThrow();
   await h.cmd("start",h.current());await h.run();
   await expect(h.cmd("send",{...h.current(),text:"delivery"})).rejects.toThrow();
   await h.cmd("approve",{...h.current(),text:"reviewed"});
   const params={...h.current(),client:"+201111111111",text:"reviewed"};
   await Promise.allSettled([h.cmd("send",params),h.cmd("send",params)]);
   expect(h.sent).toEqual([phone+"reviewed"]);
   h.team.inbound(phone,"2","revise");expect(h.current().round).toBe(2);
   expect(h.current().notes[0]?.text).toContain("reviewed");h.team.stop();h.db.close();
 });
 it("returns work to the employee once and blocks a second rejection",async()=>{
   const no='{"pass":false,"notes":"fix","redo":"content"}';
   const h=setup([plan,"plan","copy",no,"new copy",no]);
   await h.cmd("new",{text:"try"});await h.run();
   expect(h.current().state).toBe("blocked");expect(h.calls.length).toBe(6);h.team.stop();h.db.close();
 });
 it("keeps simultaneous project handoffs separate and schedules another project between roles",async()=>{
   const h=setup([plan,plan]);await h.cmd("new",{text:"CUT briefing"});await h.cmd("new",{project:"drvo",text:"DRVO briefing"});
   await h.team.step();await h.team.step();
   expect(h.calls[1]).toContain("DRVO briefing");expect(h.calls[1]).not.toContain("CUT briefing");
   expect(h.team.overview()).toHaveLength(2);h.team.stop();h.db.close();
 });
 it("does not replay ambiguous delivery after restart",async()=>{
   const h=setup([...happy],true);await h.cmd("bind",{phone});h.team.inbound(phone,"1","ask");
   await h.cmd("start",h.current());await h.run();await h.cmd("approve",{...h.current(),text:"ready"});
   await h.cmd("send",{...h.current(),text:"ready"});expect(h.current().state).toBe("uncertain");
   h.team.stop();const restored=new Company(h.db,h.opt);restored.start();expect(await restored.step()).toBe(false);
   expect(h.sent.length).toBe(1);restored.stop();h.db.close();
 });
 it("rejects invalid delegation and resumes from its last valid handoff",async()=>{
   const h=setup(['{"plan":{"shell":"no"}}',...happy]);await h.cmd("new",{text:"go"});await h.run();
   expect(h.current().state).toBe("blocked");await h.cmd("start",h.current());await h.run();
   expect(h.current().state).toBe("review");h.team.stop();h.db.close();
 });
});
