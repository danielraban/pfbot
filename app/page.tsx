import { Desk } from "./desk";
import { publicConfig } from "@/lib/env";

export const dynamic = "force-dynamic";

export default function Page() {
  return <Desk config={publicConfig()} />;
}
