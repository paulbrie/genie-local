"use client";

// The Frontier page (src/app/frontier): simulation workers the owner runs in the cloud, offered to outside agents
// through this server (the frontier bridge, src/lib/peers). Tabs: Workers (the pool, each one's status, how to set one
// up), Certificates, Access (the keys with the frontier scope and what each may use), Bridge (the switch, the battle
// limit, how an agent connects), Activity. Off and empty until configured: then two sentences and two ways in.

import { Plus, ShieldCheck } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { FrontierOverview } from "@/lib/peers/frontier-admin";

import { AccessSection } from "./frontier-access";
import { ActivitySection, BridgeSection } from "./frontier-bridge";
import { CertificatesSection } from "./frontier-certs";
import { WorkersSection } from "./frontier-workers";
import "./frontier.css";

type Tab = "workers" | "certificates" | "access" | "bridge" | "activity";

export function FrontierPage({ data, visitor, base }: { data: FrontierOverview; visitor: string | null; base: string }) {
  const [tab, setTab] = useState<Tab>("workers");
  // (the empty state's "Add a worker" opens the Workers tab's dialog)
  const [adding, setAdding] = useState(false);
  const empty = data.config.state === "none" && !data.workers.length && data.certs.every((c) => !c.present);
  const enabled = data.workers.filter((w) => w.enabled).length;
  const working = data.bridge.enabled && !data.bridge.problems.length;

  return (
    <main className="fr">
      <header className="fr-head">
        <div className="min-w-0 space-y-1">
          <h1 className="fr-title">Frontier</h1>
          <p className="fr-lead">
            Simulation workers you run in the cloud, lent to outside agents: they call this server with an API key over
            HTTPS, and this server reaches the workers over mutual TLS. Agents see the workers&apos; names, never where
            they are.
          </p>
        </div>
        <span className="fr-state" title={data.bridge.problems.join(" ")}>
          <span className={working ? "fr-good" : data.bridge.enabled ? "fr-amber" : "fr-muted"}>●</span>
          {data.config.state === "none" ? "Not set up" : data.bridge.enabled ? (working ? `On · ${enabled} worker${enabled === 1 ? "" : "s"}` : "On, not working yet") : "Off"}
        </span>
      </header>

      {data.config.state === "error" && <p className="fr-error">{data.config.error}</p>}

      {empty && (
        <section className="fr-empty" aria-labelledby="fr-empty-title">
          <h2 id="fr-empty-title" className="fr-empty-title">
            Lend your simulation workers to outside agents
          </h2>
          <p className="text-muted-foreground">
            Add a worker for each simulation server you run, by its private address: agents holding an API key then use
            it over HTTPS through this server, never seeing where it is. Certificates come next (this server makes them,
            or takes yours), and nothing is offered until you create a key and switch the bridge on.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => {
                setTab("workers");
                setAdding(true);
              }}
            >
              <Plus /> Add a worker
            </Button>
            <Button variant="outline" onClick={() => setTab("certificates")}>
              <ShieldCheck /> Certificates
            </Button>
          </div>
        </section>
      )}

      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsList className="fr-tabs-list" aria-label="Frontier">
          <TabsTrigger value="workers">Workers</TabsTrigger>
          <TabsTrigger value="certificates">Certificates</TabsTrigger>
          <TabsTrigger value="access">Access</TabsTrigger>
          <TabsTrigger value="bridge">Bridge</TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
        </TabsList>
        <TabsContent value="workers">
          <WorkersSection data={data} adding={adding} setAdding={setAdding} toCertificates={() => setTab("certificates")} />
        </TabsContent>
        <TabsContent value="certificates">
          <CertificatesSection data={data} />
        </TabsContent>
        <TabsContent value="access">
          <AccessSection data={data} visitor={visitor} base={base} />
        </TabsContent>
        <TabsContent value="bridge">
          <BridgeSection data={data} base={base} />
        </TabsContent>
        <TabsContent value="activity">
          <ActivitySection data={data} />
        </TabsContent>
      </Tabs>
    </main>
  );
}
