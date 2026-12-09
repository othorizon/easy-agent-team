CREATE TABLE "mcp_tool_catalog" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"config_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"input_schema" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"output_schema" jsonb,
	"annotations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"missing_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "approval_request" ADD COLUMN "self_confirm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app" ADD COLUMN "deploy_self_confirm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_config" ADD COLUMN "tools_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_config" ADD COLUMN "tools_sync_status" text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_config" ADD COLUMN "tools_sync_error" text;--> statement-breakpoint
ALTER TABLE "mcp_config" ADD COLUMN "call_timeout_ms" integer;--> statement-breakpoint
ALTER TABLE "mcp_gateway_call" ADD COLUMN "entry" text DEFAULT 'gateway' NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_subscription" ADD COLUMN "self_confirm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "require_cli_self_confirm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_tool_catalog" ADD CONSTRAINT "mcp_tool_catalog_config_id_mcp_config_id_fk" FOREIGN KEY ("config_id") REFERENCES "public"."mcp_config"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_tool_catalog_config_name_idx" ON "mcp_tool_catalog" USING btree ("config_id","name");--> statement-breakpoint
CREATE INDEX "mcp_tool_catalog_config_enabled_idx" ON "mcp_tool_catalog" USING btree ("config_id","enabled");
--> statement-breakpoint
DROP FUNCTION eat_request_record(text,uuid,uuid,uuid,uuid,text,text,text,text,jsonb,text,text,text,text,uuid,timestamptz,timestamptz,boolean);--> statement-breakpoint
CREATE FUNCTION eat_request_record(k text, s uuid, r uuid, u uuid, o uuid, g text, n text, href text,
  why text, data jsonb, st text, rejection text, execution_state text, execution_error text,
  actor uuid, created timestamptz, decided timestamptz, new_round boolean DEFAULT false,
  self_confirm_flag boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE prev approval_request; next_round integer; rid uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('approval-group:' || g,0));
  SELECT * INTO prev FROM approval_request WHERE group_key=g AND latest FOR UPDATE;
  IF prev.id IS NOT NULL AND NOT new_round AND prev.source_id=s THEN
    UPDATE approval_request SET
      status=CASE WHEN prev.status<>'pending' THEN prev.status ELSE st END,
      rejection_reason=CASE WHEN prev.status='pending' AND st='rejected' THEN rejection ELSE prev.rejection_reason END,
      execution=execution_state, execution_error=eat_request_record.execution_error,
      details=CASE WHEN k='env' AND st='approved' THEN prev.details || jsonb_build_object('grantExpiresAt',data->'grantExpiresAt') ELSE prev.details END,
      decided_by=CASE WHEN prev.status='pending' AND st<>'pending' THEN actor ELSE prev.decided_by END,
      decided_at=CASE WHEN prev.status='pending' AND st<>'pending' THEN decided ELSE prev.decided_at END
    WHERE id=prev.id;
    IF prev.status='pending' AND st IN ('approved','rejected') THEN
      INSERT INTO approval_notification(request_id,event) VALUES(prev.id,st) ON CONFLICT DO NOTHING;
    END IF;
    RETURN;
  END IF;
  IF prev.status='pending' THEN
    RAISE EXCEPTION '同一事项已有待审批申请' USING ERRCODE='23505';
  END IF;
  next_round := coalesce(prev.round,0)+1;
  UPDATE approval_request SET latest=false WHERE group_key=g AND latest;
  INSERT INTO approval_request(type,source_id,resource_id,requester_id,owner_id,group_key,round,
    target_name,resource_url,reason,details,status,rejection_reason,execution,execution_error,
    decided_by,created_at,decided_at,self_confirm)
  VALUES(k,s,r,u,o,g,next_round,n,href,coalesce(why,''),data,st,rejection,execution_state,
    eat_request_record.execution_error,actor,created,decided,coalesce(self_confirm_flag,false)) RETURNING id INTO rid;
  IF st='pending' THEN INSERT INTO approval_notification(request_id,event) VALUES(rid,'submitted'); END IF;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION eat_request_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j jsonb; oldj jsonb; k text; st text; x text; rid uuid; uid uuid; oid uuid;
  g text; n text; href text; why text; data jsonb; actor uuid; decided timestamptz; again boolean := false;
  sc boolean := false;
BEGIN
  j := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  oldj := CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END;
  k := CASE TG_TABLE_NAME WHEN 'access_request' THEN 'env' WHEN 'mcp_subscription' THEN 'mcp'
    WHEN 'db_assignment' THEN 'db' WHEN 'oss_space' THEN 'oss' ELSE 'app' END;
  IF TG_OP='DELETE' THEN
    IF k='mcp' AND EXISTS(SELECT 1 FROM mcp_config WHERE id=(j->>'config_id')::uuid) THEN
      UPDATE approval_request SET status='withdrawn',closed_reason='申请人撤回订阅',decided_at=now()
        WHERE type=k AND source_id=(j->>'id')::uuid AND status='pending';
      UPDATE approval_request SET execution='revoked' WHERE type=k AND source_id=(j->>'id')::uuid AND status='approved' AND latest;
      RETURN OLD;
    END IF;
    UPDATE approval_request SET execution='deleted' WHERE type=k AND source_id=(j->>'id')::uuid AND status='approved' AND latest;
    UPDATE approval_request SET status='invalid', closed_reason='资源或申请记录已删除', decided_at=now()
      WHERE type=k AND source_id=(j->>'id')::uuid AND status='pending';
    RETURN OLD;
  END IF;
  st := j->>'status';
  actor := (j->>'decided_by')::uuid;
  decided := (j->>'decided_at')::timestamptz;
  data := '{}'::jsonb;
  IF k='env' THEN
    rid := (j->>'environment_id')::uuid; uid := (j->>'requester_id')::uuid;
    SELECT owner_id, name, '/envs/' || slug INTO oid,n,href FROM environment WHERE id=rid;
    data := jsonb_build_object('keys',j->'keys','environmentSlug',substring(href from 7),'grantExpiresAt',j->'grant_expires_at');
    SELECT string_agg(v,',' ORDER BY v) INTO g FROM (SELECT DISTINCT jsonb_array_elements_text(j->'keys') v) q;
    why := j->>'reason';
  ELSIF k='mcp' THEN
    IF j->>'source'<>'manual' OR ((j->>'excluded')::boolean)
      OR (st='approved' AND j->>'decided_by'=j->>'user_id' AND NOT (TG_OP='UPDATE' AND oldj->>'status'='pending')) THEN
      UPDATE approval_request SET status='withdrawn',closed_reason='已通过其他方式取得权限或撤回订阅',decided_at=now()
        WHERE type=k AND source_id=(j->>'id')::uuid AND status='pending';
      RETURN NEW;
    END IF;
    rid := (j->>'config_id')::uuid; uid := (j->>'user_id')::uuid;
    SELECT owner_id,name,'/mcp-configs' INTO oid,n,href FROM mcp_config WHERE id=rid;
    data := jsonb_build_object('configId',rid); why := j->>'reason';
    sc := coalesce((j->>'self_confirm')::boolean, false);
  ELSIF k='db' THEN
    rid := (j->>'instance_id')::uuid; uid := (j->>'requester_id')::uuid;
    SELECT name INTO n FROM db_instance WHERE id=rid;
    n := (j->>'db_name') || ' @ ' || coalesce(n,'已删除实例');
    href := '/db/' || (j->>'id'); why := j->>'purpose';
    data := jsonb_build_object('instanceId',rid,'dbName',j->>'db_name');
    g := j->>'db_name';
    IF st IN ('provisioning','active','failed','disabled','deleted') THEN x:=st; st:='approved'; END IF;
    IF TG_OP='UPDATE' AND oldj->>'status'='pending' AND st<>'pending' THEN decided:=now(); END IF;
  ELSIF k='oss' THEN
    rid := (j->>'id')::uuid; uid := (j->>'owner_id')::uuid;
    n := j->>'name'; href := '/oss/' || rid; why := j->>'purpose';
    data := jsonb_build_object('prefix',j->>'prefix','name',n);
    IF st IN ('provisioning','active','failed','revoking','revoked') THEN x:=st; st:='approved'; END IF;
    IF TG_OP='UPDATE' AND oldj->>'status'='pending' AND st<>'pending' THEN decided:=now(); END IF;
  ELSE
    rid := (j->>'id')::uuid; uid := (j->>'owner_id')::uuid;
    n := j->>'name'; href := '/apps/' || (j->>'slug');
    data := jsonb_build_object('repoVersion',j->'repo_version','repoUrl',j->>'repo_url','branch',j->>'branch','slug',j->>'slug');
    why := '申请当前仓库的部署权限'; actor := (j->>'approved_by')::uuid; decided := (j->>'approved_at')::timestamptz;
    st := CASE WHEN (j->>'deploy_approved')::boolean AND j->>'approved_repo_version'=j->>'repo_version' THEN 'approved' ELSE 'pending' END;
    sc := coalesce((j->>'deploy_self_confirm')::boolean, false);
    IF TG_OP='UPDATE' AND oldj->>'repo_version' IS DISTINCT FROM j->>'repo_version' THEN
      UPDATE approval_request SET status='invalid',closed_reason='应用已更换仓库',decided_at=now()
        WHERE type='app' AND source_id=rid AND status='pending';
      again := true;
    ELSIF TG_OP='UPDATE' AND st='pending' THEN
      IF (oldj->>'deploy_approved')::boolean THEN
        UPDATE approval_request SET execution='revoked' WHERE type='app' AND source_id=rid AND latest;
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  g := k || ':' || rid || ':' || uid || ':' || coalesce(g,'');
  IF TG_OP='UPDATE' AND st='pending' AND oldj->>'status' IS DISTINCT FROM 'pending' THEN again:=true; END IF;
  PERFORM eat_request_record(k,(j->>'id')::uuid,rid,uid,oid,g,coalesce(n,'已删除资源'),coalesce(href,'/requests'),
    why,data,st,j->>'rejection_reason',x,coalesce(j->>'last_error',j->>'error'),actor,
    CASE WHEN again THEN now() ELSE (j->>'created_at')::timestamptz END,decided,again,sc);
  RETURN NEW;
END $$;
