using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Hangar.Server.FileSystem;

/// <summary>
/// GitLab merge requests, answered in the same shapes <see cref="GitHubService"/> answers pull
/// requests in, so the review UI does not have to know which forge a review came from. Read through
/// the <c>glab</c> CLI for the reason GitHub is read through gh: it already holds the user's
/// credentials, per host, so a self-hosted GitLab works the moment <c>glab auth login --hostname</c>
/// has been run for it, and nothing here keeps a token.
///
/// <para>A GitLab repo is named <c>host/group/…/project</c> — the host because GitLab is as often
/// self-hosted as not, and the whole path because GitLab nests groups. That is also what tells one
/// apart from a GitHub <c>owner/name</c>: three or more parts, the first a GitLab host name
/// (see <see cref="IsKey"/>).</para>
///
/// <para>Everything goes through <c>glab api</c> rather than <c>glab mr …</c>: the REST answers are
/// stable JSON, carry the commit shas a review needs, and do not change with glab's own output
/// formatting from one release to the next.</para>
/// </summary>
internal static class GitLabService
{
    // GitLab's page size ceiling. A list is one page (GitHubService.MaxPulls is a hundred too); the
    // diffs and commits of one merge request are paged through, up to MaxPages.
    private const int PerPage = 100;
    private const int MaxPages = 20;

    /// <summary>
    /// Whether a remote's host is a GitLab. By name, the way GitHub Enterprise hosts are recognised:
    /// gitlab.com and the "gitlab.<em>company</em>" a self-hosted instance is nearly always called.
    /// </summary>
    internal static bool IsGitLabHost(string host) =>
        host.Contains("gitlab", StringComparison.OrdinalIgnoreCase);

    /// <summary>A repo key that names a GitLab project: <c>host/group/project</c>, any depth of group.</summary>
    internal static bool IsKey(string? key)
    {
        if (string.IsNullOrEmpty(key)) return false;
        var parts = key.Split('/');
        return parts.Length >= 3 && parts[0].Contains('.') && IsGitLabHost(parts[0]);
    }

    private static (string Host, string Path) Split(string key)
    {
        var slash = key.IndexOf('/');
        return (key[..slash], key[(slash + 1)..]);
    }

    /// <summary>The REST path of a project: its full path, escaped into one segment.</summary>
    private static string Project(string key) => $"projects/{Uri.EscapeDataString(Split(key).Path)}";

    /// <summary>
    /// The project and merge request number a merge request's web address names —
    /// <c>https://gitlab.com/group/sub/project/-/merge_requests/42</c>, with or without a tab after
    /// the number — or null for anything else.
    /// </summary>
    internal static (string Repo, int Number)? ParseMergeRequestUrl(Uri uri)
    {
        var parts = uri.AbsolutePath.Trim('/').Split('/');
        var dash = Array.IndexOf(parts, "-");
        if (dash < 2 || parts.Length < dash + 3) return null;
        if (!parts[dash + 1].Equals("merge_requests", StringComparison.OrdinalIgnoreCase)) return null;
        if (!int.TryParse(parts[dash + 2], out var number) || number <= 0) return null;
        return SessionRepoStore.Validate($"{uri.Host.ToLowerInvariant()}/{string.Join('/', parts[..dash])}") is { } repo ? (repo, number) : null;
    }

    public static async Task<GitHubPullList> PullsAsync(string workingDir, string key, string state, CancellationToken ct)
    {
        // GitHub's "closed" includes merged, which is what the picker's Closed tab promises; GitLab
        // keeps the two apart, so that tab is the two lists asked together and merged by recency.
        var states = state switch
        {
            "closed" => new[] { "closed", "merged" },
            "merged" => new[] { "merged" },
            "all" => new[] { "all" },
            _ => new[] { "opened" },
        };
        var calls = states.Select(s => GlabAsync(workingDir, key, ct,
            $"{Project(key)}/merge_requests?state={s}&order_by=updated_at&sort=desc&per_page={PerPage}")).ToArray();
        await Task.WhenAll(calls);

        var rows = new List<GitHubPull>();
        foreach (var call in calls)
        {
            var (ok, stdout, error) = call.Result;
            if (!ok) return new GitHubPullList(true, key, Array.Empty<GitHubPull>(), error);
            if (!TryParse(stdout, out var doc))
                return new GitHubPullList(true, key, Array.Empty<GitHubPull>(), "GitLab returned something we could not read.");
            using (doc)
            {
                if (doc.RootElement.ValueKind != JsonValueKind.Array)
                    return new GitHubPullList(true, key, Array.Empty<GitHubPull>(), "GitLab returned something we could not read.");
                rows.AddRange(doc.RootElement.EnumerateArray().Where(m => m.ValueKind == JsonValueKind.Object).Select(m => ToPull(m)));
            }
        }
        // ISO 8601 in one zone sorts as text.
        var list = rows.OrderByDescending(p => p.UpdatedAt, StringComparer.Ordinal).Take(PerPage).ToList();
        return new GitHubPullList(true, key, list, null);
    }

    public static async Task<GitHubPullDetail> PullAsync(
        string workingDir, string key, int number, PullViewStore? viewed, CancellationToken ct)
    {
        var meta = GlabAsync(workingDir, key, ct, $"{Project(key)}/merge_requests/{number}");
        var diffs = MergeRequestDiffsAsync(workingDir, key, number, ct);
        await Task.WhenAll(meta, diffs);

        var (metaOk, metaOut, metaError) = meta.Result;
        if (!metaOk)
            return new GitHubPullDetail(null, "", Array.Empty<GitHubPullFile>(), metaError, Array.Empty<string>());
        if (!TryParse(metaOut, out var doc))
            return new GitHubPullDetail(
                null, "", Array.Empty<GitHubPullFile>(), "GitLab returned something we could not read.",
                Array.Empty<string>());

        using (doc)
        {
            var m = doc.RootElement;
            if (m.ValueKind != JsonValueKind.Object)
                return new GitHubPullDetail(
                    null, "", Array.Empty<GitHubPullFile>(), "GitLab returned something we could not read.",
                    Array.Empty<string>());
            var (diffOk, entries, diffError) = diffs.Result;
            var files = diffOk ? ToFiles(entries) : Array.Empty<GitHubPullFile>();
            // GitLab's merge request carries no line counts, and its "changes_count" is a string that
            // turns into "1000+" past a point — so the counts are the ones the diff itself gives.
            var pull = ToPull(m) with
            {
                Additions = files.Sum(f => f.Additions),
                Deletions = files.Sum(f => f.Deletions),
                ChangedFiles = diffOk ? entries.Count : int.TryParse(Str(m, "changes_count"), out var n) ? n : 0,
            };
            var shas = files.Where(f => f.Sha.Length > 0).GroupBy(f => f.Path).ToDictionary(g => g.Key, g => g.First().Sha);
            return new GitHubPullDetail(
                pull, Str(m, "description"), files,
                diffOk ? null : diffError,
                viewed?.Viewed(key, number, shas) ?? Array.Empty<string>());
        }
    }

    public static async Task<GitHubPullRefs> RefsAsync(string workingDir, string key, int number, CancellationToken ct)
    {
        var (ok, stdout, error) = await GlabAsync(workingDir, key, ct, $"{Project(key)}/merge_requests/{number}");
        if (!ok) return new GitHubPullRefs("", "", error);
        if (!TryParse(stdout, out var doc)) return new GitHubPullRefs("", "", "GitLab returned something we could not read.");
        using (doc)
        {
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
                return new GitHubPullRefs("", "", "GitLab returned something we could not read.");
            var (head, @base) = Refs(doc.RootElement);
            return new GitHubPullRefs(head, @base, null);
        }
    }

    public static async Task<GitHubPullTitle> TitleAsync(string workingDir, string key, int number, CancellationToken ct)
    {
        var (ok, stdout, error) = await GlabAsync(workingDir, key, ct, $"{Project(key)}/merge_requests/{number}");
        if (!ok) return new GitHubPullTitle("", error);
        if (!TryParse(stdout, out var doc)) return new GitHubPullTitle("", "GitLab returned something we could not read.");
        using (doc)
            return doc.RootElement.ValueKind == JsonValueKind.Object
                ? new GitHubPullTitle(Str(doc.RootElement, "title"), null)
                : new GitHubPullTitle("", "GitLab returned something we could not read.");
    }

    /// <summary>
    /// The merge request's commits, oldest first. GitLab lists them newest first. Each commit's
    /// <c>parent_ids</c> is what a single commit is diffed against; where an older GitLab leaves it out,
    /// the commit before it in the list stands in, and the merge request's base for the first.
    /// </summary>
    public static async Task<GitHubPullCommits> CommitsAsync(string workingDir, string key, int number, CancellationToken ct)
    {
        var (ok, items, error) = await PagedAsync(workingDir, key, $"{Project(key)}/merge_requests/{number}/commits", ct);
        if (!ok) return new GitHubPullCommits(Array.Empty<GitHubPullCommit>(), error);

        var list = new List<GitHubPullCommit>();
        string? missingParentBase = null;
        foreach (var c in Enumerable.Reverse(items))
        {
            if (c.ValueKind != JsonValueKind.Object) continue;
            var sha = Str(c, "id");
            if (!GitHubService.IsCommitSha(sha)) continue;
            var parent = c.TryGetProperty("parent_ids", out var p) && p.ValueKind == JsonValueKind.Array && p.GetArrayLength() > 0
                ? p[0].GetString() ?? ""
                : list.Count > 0 ? list[^1].Sha : (missingParentBase ??= await BaseAsync(workingDir, key, number, ct));
            var date = Str(c, "authored_date") is { Length: > 0 } authored ? authored : Str(c, "created_at");
            list.Add(new GitHubPullCommit(sha, GitHubService.IsCommitSha(parent) ? parent : "",
                Str(c, "author_name"), date, Str(c, "message")));
        }
        return new GitHubPullCommits(list, null);
    }

    private static async Task<string> BaseAsync(string workingDir, string key, int number, CancellationToken ct)
    {
        var refs = await RefsAsync(workingDir, key, number, ct);
        return refs.BaseRefOid;
    }

    public static async Task<GitHubCommitDiff> CommitDiffAsync(string workingDir, string key, string sha, CancellationToken ct)
    {
        var (ok, items, error) = await PagedAsync(workingDir, key, $"{Project(key)}/repository/commits/{sha}/diff", ct);
        return ok
            ? new GitHubCommitDiff(sha, ToFiles(items), null)
            : new GitHubCommitDiff(sha, Array.Empty<GitHubPullFile>(), error);
    }

    public static async Task<(bool Ok, string Content, string? Error)> FileAsync(
        string workingDir, string key, string path, string sha, CancellationToken ct)
    {
        // The whole path is one escaped segment here, slashes included: that is how GitLab's files
        // endpoint names a file, unlike GitHub's contents endpoint.
        return await GlabAsync(workingDir, key, ct,
            $"{Project(key)}/repository/files/{Uri.EscapeDataString(path)}/raw?ref={sha}");
    }

    /// <summary>
    /// The merge request's diffs, file by file. The paged <c>/diffs</c> endpoint (GitLab 15.7 and
    /// later) first; an older instance answers that with a 404, and gets the one-shot
    /// <c>/changes</c> it has always had.
    /// </summary>
    private static async Task<(bool Ok, IReadOnlyList<JsonElement> Items, string? Error)> MergeRequestDiffsAsync(
        string workingDir, string key, int number, CancellationToken ct)
    {
        var paged = await PagedAsync(workingDir, key, $"{Project(key)}/merge_requests/{number}/diffs", ct);
        if (paged.Ok || paged.Error?.Contains("404") != true) return paged;

        var (ok, stdout, error) = await GlabAsync(workingDir, key, ct, $"{Project(key)}/merge_requests/{number}/changes");
        if (!ok) return (false, Array.Empty<JsonElement>(), error);
        if (!TryParse(stdout, out var doc)) return (false, Array.Empty<JsonElement>(), "GitLab returned something we could not read.");
        using (doc)
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("changes", out var changes) && changes.ValueKind == JsonValueKind.Array
                ? (true, changes.EnumerateArray().Select(e => e.Clone()).ToList(), null)
                : (true, Array.Empty<JsonElement>(), null);
    }

    /// <summary>
    /// Every item of a paged list endpoint. Paged by hand rather than with <c>glab api --paginate</c>,
    /// whose output is one JSON array per page printed back to back — not one document.
    /// </summary>
    private static async Task<(bool Ok, IReadOnlyList<JsonElement> Items, string? Error)> PagedAsync(
        string workingDir, string key, string endpoint, CancellationToken ct)
    {
        var all = new List<JsonElement>();
        var join = endpoint.Contains('?') ? '&' : '?';
        for (var page = 1; page <= MaxPages; page++)
        {
            var (ok, stdout, error) = await GlabAsync(workingDir, key, ct, $"{endpoint}{join}per_page={PerPage}&page={page}");
            if (!ok) return (false, Array.Empty<JsonElement>(), error);
            if (!TryParse(stdout, out var doc))
                return (false, Array.Empty<JsonElement>(), "GitLab returned something we could not read.");
            using (doc)
            {
                if (doc.RootElement.ValueKind != JsonValueKind.Array)
                    return (false, Array.Empty<JsonElement>(), "GitLab returned something we could not read.");
                var count = doc.RootElement.GetArrayLength();
                all.AddRange(doc.RootElement.EnumerateArray().Select(e => e.Clone()));
                if (count < PerPage) break;
            }
        }
        return (true, all, null);
    }

    /// <summary>
    /// GitLab's diff entries as the files a review draws. GitLab hands each file's hunks without git's
    /// header, so one is written back in front of them and the whole goes through the same
    /// <see cref="GitHubService.SplitPatch"/> a GitHub patch does — same parsing, same caps.
    ///
    /// <para>GitLab gives no blob sha for a file of a diff, and a "read" mark needs something that
    /// changes when the file's change does. A hash of the file's diff is that: a push that touches the
    /// file changes it, and one that does not leaves it be — which is what the mark is for.</para>
    /// </summary>
    internal static IReadOnlyList<GitHubPullFile> ToFiles(IReadOnlyList<JsonElement> entries)
    {
        var patch = new StringBuilder();
        var extra = new List<(bool TooLarge, string Sha)>();
        foreach (var e in entries.Where(e => e.ValueKind == JsonValueKind.Object))
        {
            var oldPath = Str(e, "old_path");
            var newPath = Str(e, "new_path");
            if (oldPath.Length == 0) oldPath = newPath;
            if (newPath.Length == 0) newPath = oldPath;
            var added = Bool(e, "new_file");
            var deleted = Bool(e, "deleted_file");
            var renamed = Bool(e, "renamed_file");
            var diff = Str(e, "diff");
            var tooLarge = Bool(e, "too_large") || Bool(e, "collapsed") && diff.Length == 0;

            patch.Append("diff --git a/").Append(oldPath).Append(" b/").Append(newPath).Append('\n');
            if (added) patch.Append("new file mode ").Append(Mode(e, "b_mode")).Append('\n');
            if (deleted) patch.Append("deleted file mode ").Append(Mode(e, "a_mode")).Append('\n');
            if (renamed) patch.Append("rename from ").Append(oldPath).Append("\nrename to ").Append(newPath).Append('\n');
            if (diff.Length == 0)
            {
                // No hunks and not cut short: a binary file, as GitLab serves one. A pure rename has no
                // hunks either, and says so with its rename lines alone.
                if (!tooLarge && !(renamed && !added && !deleted))
                    patch.Append("Binary files a/").Append(oldPath).Append(" and b/").Append(newPath).Append(" differ\n");
            }
            else
            {
                patch.Append("--- ").Append(added ? "/dev/null" : "a/" + oldPath).Append('\n');
                patch.Append("+++ ").Append(deleted ? "/dev/null" : "b/" + newPath).Append('\n');
                patch.Append(diff);
                if (!diff.EndsWith('\n')) patch.Append('\n');
            }

            var sha = Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes($"{oldPath}\0{newPath}\0{diff}"))).ToLowerInvariant();
            extra.Add((tooLarge, sha));
        }

        // One "diff --git" per entry, and none inside a hunk (every hunk line starts with a space, a
        // +, a - or a backslash), so the split files line up with the entries one for one.
        var files = GitHubService.SplitPatch(patch.ToString());
        return files.Select((f, i) => i < extra.Count
            ? (extra[i].TooLarge ? f with { Truncated = true, Diff = "" } : f) with { Sha = extra[i].Sha }
            : f).ToList();
    }

    private static string Mode(JsonElement e, string name) => Str(e, name) is { Length: > 0 } m && m != "0" ? m : "100644";

    private static (string Head, string Base) Refs(JsonElement m)
    {
        if (m.TryGetProperty("diff_refs", out var refs) && refs.ValueKind == JsonValueKind.Object)
            return (Str(refs, "head_sha"), Str(refs, "base_sha"));
        // A merge request whose diff GitLab has not worked out yet: its head is known, its base not.
        return (Str(m, "sha"), "");
    }

    /// <summary>A merge request in the shape the review UI reads a pull request in.</summary>
    private static GitHubPull ToPull(JsonElement m)
    {
        var (head, @base) = Refs(m);
        var author = m.TryGetProperty("author", out var a) && a.ValueKind == JsonValueKind.Object ? Str(a, "username") : "";
        // The picker colours a row by GitHub's states. "locked" is GitLab's open-but-frozen — open.
        var state = Str(m, "state") switch
        {
            "merged" => "MERGED",
            "closed" => "CLOSED",
            _ => "OPEN",
        };
        return new GitHubPull(
            m.TryGetProperty("iid", out var iid) && iid.ValueKind == JsonValueKind.Number && iid.TryGetInt32(out var n) ? n : 0,
            Str(m, "title"), author, state,
            Bool(m, "draft") || Bool(m, "work_in_progress"),
            Str(m, "source_branch"), Str(m, "target_branch"), Str(m, "web_url"),
            Str(m, "updated_at"),
            0, 0, 0,
            GitHubService.IsCommitSha(head) ? head : "", GitHubService.IsCommitSha(@base) ? @base : "");
    }

    private static string Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) ? v.ValueKind switch
        {
            JsonValueKind.String => v.GetString() ?? "",
            JsonValueKind.Number => v.GetRawText(),
            _ => "",
        } : "";

    private static bool Bool(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;

    private static bool TryParse(string text, out JsonDocument doc)
    {
        try
        {
            doc = JsonDocument.Parse(text);
            return true;
        }
        catch (JsonException)
        {
            doc = null!;
            return false;
        }
    }

    /// <summary>Run <c>glab api</c> against the host a repo key names.</summary>
    private static Task<(bool Ok, string Stdout, string? Error)> GlabAsync(
        string workingDir, string key, CancellationToken ct, string endpoint) =>
        GitHubService.CliAsync(GitHubService.Cli.GitLab, workingDir, ct,
            "api", "--hostname", Split(key).Host, endpoint);
}
