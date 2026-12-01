import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ writes: [] as Array<{table:string; payload:Record<string,unknown>}>, upload:vi.fn(async () => ({error:null})), remove:vi.fn(async () => ({error:null})) }));
vi.mock("next/navigation", () => ({redirect:(url:string) => {throw new Error(`REDIRECT:${url}`);}}));
vi.mock("next/cache", () => ({revalidatePath:vi.fn()}));
vi.mock("@/lib/auth", () => ({requireUser:vi.fn(async()=>({id:"synthetic-user"}))}));
vi.mock("@/lib/product-queue", () => ({recalculateProductQueues:vi.fn()}));
vi.mock("@/lib/demand/canonical-customer-queue-cache", () => ({revalidateCanonicalCustomerQueue:vi.fn()}));
vi.mock("@/lib/orders/orders-projection-cache", () => ({revalidateOrdersProjection:vi.fn()}));
vi.mock("@/lib/orders/erp-health-cache", () => ({revalidateErpHealth:vi.fn()}));
vi.mock("@/lib/quickbooks/integration", () => ({appendQuickbooksInternalMemoForOrder:vi.fn(),syncQuickbooksInvoice:vi.fn()}));
vi.mock("@/lib/orders/orders-schema-columns", () => ({loadOrderTableColumnSet:vi.fn(async()=>new Set(["document_type","note","is_restricted","shipment_id"]))}));
vi.mock("@/lib/supabase/admin", () => ({getSupabaseAdmin:()=>({
  storage:{from:()=>({upload:state.upload,remove:state.remove})},
  from:(table:string)=>{
    if(!["order_attachments","audit_log"].includes(table)) throw new Error(`Unexpected business table: ${table}`);
    const q={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:{id:"attachment",file_name:"camera.jpg",file_path:"order/photo.jpg"},error:null}),
      insert:async(payload:Record<string,unknown>)=>{state.writes.push({table,payload});return {error:null};},
      delete:()=>q,then:(resolve:(value:unknown)=>unknown)=>Promise.resolve({error:null}).then(resolve)};
    return q;
  }
})}));
import { uploadOrderAttachmentAction, deleteOrderAttachmentAction } from "@/app/(protected)/orders/actions";
import { revalidatePath } from "next/cache";
import { revalidateOrdersProjection } from "@/lib/orders/orders-projection-cache";
import { loadOrderTableColumnSet } from "@/lib/orders/orders-schema-columns";
const form=()=>{const data=new FormData();data.set("order_id","order");return data;};
beforeEach(()=>{vi.clearAllMocks();state.writes=[];});
it("saves and audits a photo without forcing inventory or queue rebuilds",async()=>{
  const data=form();data.set("attachments",new File(["photo"],"camera.jpg",{type:"image/jpeg"}));data.set("document_type","PHOTO");
  await expect(uploadOrderAttachmentAction(data)).rejects.toThrow("Uploaded%201%20file(s)%20successfully.");
  expect(state.upload).toHaveBeenCalledOnce();
  expect(state.writes.map(w=>w.table)).toEqual(["order_attachments","audit_log"]);
  expect(state.writes[0].payload).toMatchObject({shipping_order_id:"order",file_name:"camera.jpg",document_type:"PHOTO",is_restricted:false});
  expect(loadOrderTableColumnSet).toHaveBeenCalledOnce();
  expect(revalidatePath).not.toHaveBeenCalled();
  expect(revalidateOrdersProjection).not.toHaveBeenCalled();
});
it("does not reset shared caches when removing a document",async()=>{
  const data=form();data.set("attachment_id","attachment");data.set("delete_intent","DELETE_ATTACHMENT");
  await expect(deleteOrderAttachmentAction(data)).rejects.toThrow("Document+removed#documents");
  expect(state.remove).toHaveBeenCalledOnce();
  expect(revalidatePath).not.toHaveBeenCalled();
  expect(revalidateOrdersProjection).not.toHaveBeenCalled();
});
it("reports storage failure without recording successful metadata or expiring caches",async()=>{
  state.upload.mockResolvedValueOnce({error:{message:"Storage unavailable"}} as never);
  const data=form();data.set("attachments",new File(["photo"],"camera.jpg",{type:"image/jpeg"}));
  await expect(uploadOrderAttachmentAction(data)).rejects.toThrow("Storage%20unavailable");
  expect(state.writes).toEqual([]);
  expect(revalidateOrdersProjection).not.toHaveBeenCalled();
});
