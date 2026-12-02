import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Ban, Loader2, ShieldCheck } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { z } from "zod";

const emailSchema = z.string().email();

export function SubmissionSecurityPanel() {
  const utils = trpc.useUtils();
  const submissionBlocks = trpc.admin.submissionBlocks.useQuery();
  const formId = useId();
  const [email, setEmail] = useState("");
  const [reason, setReason] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);

  const blockSubmitter = trpc.admin.blockSubmitter.useMutation({
    onSuccess: async () => {
      setEmail("");
      setReason("");
      setEmailError(null);
      toast.success("Email blocked from submitting use cases.");
      await utils.admin.submissionBlocks.invalidate();
    },
    onError: error => {
      toast.error(`Unable to block submitter: ${error.message}`);
    },
  });

  const unblockSubmitter = trpc.admin.unblockSubmitter.useMutation({
    onSuccess: async () => {
      toast.success("Submission block removed.");
      await utils.admin.submissionBlocks.invalidate();
    },
    onError: error => {
      toast.error(`Unable to remove submission block: ${error.message}`);
    },
  });

  const handleBlock = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (blockSubmitter.isPending) return;

    const parsedEmail = emailSchema.safeParse(email.trim());
    if (!parsedEmail.success) {
      setEmailError("Enter a valid email address.");
      return;
    }

    setEmailError(null);
    blockSubmitter.mutate({
      email: parsedEmail.data,
      reason: reason.trim() || undefined,
    });
  };

  return (
    <section className="bg-card rounded-xl border p-6 space-y-5">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 shrink-0 rounded-lg bg-primary/10 flex items-center justify-center">
          <ShieldCheck size={20} className="text-primary" />
        </div>
        <div>
          <h3 className="font-semibold text-sm">Submission Security</h3>
          <p className="text-xs text-muted-foreground">
            Manage blocked submitters and review server-side protections
          </p>
        </div>
      </div>

      <Separator />

      <div className="bg-muted/30 rounded-lg p-4 space-y-3">
        <h4 className="text-xs font-semibold">Active protections</h4>
        <p className="text-xs text-muted-foreground">
          Submission blocks are enforced on the server by account ID or email
          address, not just in the website form. A submitter matching either
          block cannot submit use cases, including through the API.
        </p>
        <dl className="grid gap-3 sm:grid-cols-2">
          <div className="bg-muted/50 rounded-lg p-3">
            <dt className="text-[11px] text-muted-foreground mb-1">
              Website submissions
            </dt>
            <dd className="text-xs font-medium">
              1 per minute · 3 per hour · 10 per day
            </dd>
          </div>
          <div className="bg-muted/50 rounded-lg p-3">
            <dt className="text-[11px] text-muted-foreground mb-1">
              API imports
            </dt>
            <dd className="text-xs font-medium">20 per hour · 100 per day</dd>
          </div>
          <div className="bg-muted/50 rounded-lg p-3">
            <dt className="text-[11px] text-muted-foreground mb-1">
              Screenshot uploads
            </dt>
            <dd className="text-xs font-medium">20 per hour</dd>
          </div>
          <div className="bg-muted/50 rounded-lg p-3">
            <dt className="text-[11px] text-muted-foreground mb-1">
              AI summaries
            </dt>
            <dd className="text-xs font-medium">10 per hour</dd>
          </div>
        </dl>
        <p className="text-xs text-muted-foreground">
          Recent duplicate submissions from the same account are also blocked.
          CAPTCHA is not enabled yet.
        </p>
      </div>

      <form onSubmit={handleBlock} noValidate className="space-y-3">
        <h4 className="text-xs font-semibold">Block an email address</h4>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor={`${formId}-email`} className="text-xs font-medium">
              Email address
            </label>
            <Input
              id={`${formId}-email`}
              type="email"
              value={email}
              onChange={event => {
                setEmail(event.target.value);
                setEmailError(null);
              }}
              placeholder="submitter@example.com"
              autoComplete="off"
              spellCheck={false}
              required
              disabled={blockSubmitter.isPending}
              aria-invalid={!!emailError}
              aria-describedby={
                emailError ? `${formId}-email-error` : undefined
              }
              className="text-xs"
            />
            {emailError && (
              <p
                id={`${formId}-email-error`}
                role="alert"
                className="text-xs text-destructive"
              >
                {emailError}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`${formId}-reason`} className="text-xs font-medium">
              Reason <span className="text-muted-foreground">(optional)</span>
            </label>
            <Input
              id={`${formId}-reason`}
              value={reason}
              onChange={event => setReason(event.target.value)}
              placeholder="For example, repeated spam submissions"
              disabled={blockSubmitter.isPending}
              className="text-xs"
            />
          </div>
        </div>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          className="gap-1.5"
          disabled={blockSubmitter.isPending || !email.trim()}
        >
          {blockSubmitter.isPending ? (
            <Loader2 size={13} className="animate-spin" />
          ) : (
            <Ban size={13} />
          )}
          {blockSubmitter.isPending ? "Blocking…" : "Block Email"}
        </Button>
      </form>

      <Separator />

      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <h4 className="text-xs font-semibold">Blocked submitters</h4>
          {submissionBlocks.data && (
            <Badge variant="outline" className="text-[11px]">
              {submissionBlocks.data.length}
            </Badge>
          )}
          {submissionBlocks.isFetching && !submissionBlocks.isLoading && (
            <Loader2
              size={13}
              className="animate-spin text-muted-foreground"
              aria-label="Refreshing blocked submitters"
            />
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Email and account ID blocks are listed separately. Removing one does
          not remove another matching block. Reserved incident email and account
          ID blocks cannot be removed here.
        </p>

        {submissionBlocks.isLoading ? (
          <div
            role="status"
            className="flex items-center gap-2 py-4 text-xs text-muted-foreground"
          >
            <Loader2 size={14} className="animate-spin" />
            Loading blocked submitters…
          </div>
        ) : submissionBlocks.isError ? (
          <div className="bg-destructive/5 rounded-lg border border-destructive/20 p-3 space-y-2">
            <p role="alert" className="text-xs text-destructive">
              Unable to load blocked submitters:{" "}
              {submissionBlocks.error.message}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-1.5"
              disabled={submissionBlocks.isFetching}
              onClick={() => void submissionBlocks.refetch()}
            >
              {submissionBlocks.isFetching && (
                <Loader2 size={13} className="animate-spin" />
              )}
              Try Again
            </Button>
          </div>
        ) : !submissionBlocks.data?.length ? (
          <p className="bg-muted/50 rounded-lg p-3 text-xs text-muted-foreground">
            No blocked submitters.
          </p>
        ) : (
          <div className="rounded-lg border overflow-hidden">
            <Table className="text-xs">
              <TableHeader>
                <TableRow>
                  <TableHead>Submitter</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Blocked on</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {submissionBlocks.data.map(block => {
                  const isUnblocking =
                    unblockSubmitter.isPending &&
                    unblockSubmitter.variables?.id === block.id;

                  return (
                    <TableRow key={block.id}>
                      <TableCell className="whitespace-normal break-words">
                        <p className="text-[11px] text-muted-foreground mb-1">
                          {block.kind === "email" ? "Email" : "Account ID"}
                        </p>
                        <p className="font-mono">{block.value}</p>
                      </TableCell>
                      <TableCell className="whitespace-normal break-words text-muted-foreground">
                        {block.reason || "No reason provided"}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {block.createdAt.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="gap-1.5"
                          disabled={unblockSubmitter.isPending}
                          aria-label={`Unblock ${block.kind === "email" ? "email" : "account ID"} ${block.value}`}
                          onClick={() => {
                            if (!unblockSubmitter.isPending) {
                              unblockSubmitter.mutate({ id: block.id });
                            }
                          }}
                        >
                          {isUnblocking && (
                            <Loader2 size={13} className="animate-spin" />
                          )}
                          {isUnblocking ? "Unblocking…" : "Unblock"}
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </section>
  );
}
