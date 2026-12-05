using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Hangar.Contract;

namespace Hangar.Server.Sessions;

/// <summary>What the page is told about the default folder.</summary>
/// <param name="Folder">The folder as set in Settings; "" when it was never set.</param>
/// <param name="Effective">The folder sessions actually go to: <paramref name="Folder"/>, else <c>~/Hangar</c>.</param>
/// <param name="Subfolders">Whether each session gets a new subfolder of its own instead of sharing the folder.</param>
/// <param name="ProjectId">The "Default folder" project, once there is one; null before the first use.</param>
public sealed record DefaultFolderState(string Folder, string Effective, bool Subfolders, string? ProjectId);

/// <summary>A folder made ready for one new session, and the project it is in.</summary>
public sealed record PreparedFolder(string Path, string? ProjectId);

/// <summary>
/// The folder a session starts in when it is started from the empty main area without a project picked,
/// persisted to <c>%LocalAppData%\Hangar\default-folder.json</c>. A node's own setting, like its projects.
///
/// <para>The folder is linked to a project of its own, "Default folder", made the first time the folder is
/// used. That is what gives these sessions a heading in the sidebar, groups to file them in, and a place
/// in every list that is arranged by project, with no special case anywhere: it is a project like any
/// other, and can be renamed, recoloured or deleted like one (a deleted one is made again on the next use).
/// A link covers everything under the folder, so the subfolders a session can be given join it too.</para>
///
/// <para>A folder another project already links is left there: that is a statement the user made about
/// it, and the default folder doesn't overrule it.</para>
/// </summary>
public sealed class DefaultFolderStore
{
    private const string ProjectName = "Default folder";
    private const string ProjectIcon = "home";
    private const int MaxSlugLength = 40;
    private static readonly Regex Words = new(@"[\p{L}\p{Nd}]+", RegexOptions.CultureInvariant);

    private readonly string _file;
    private readonly ProjectStore _projects;
    private readonly ILogger<DefaultFolderStore> _log;
    private readonly object _lock = new();
    private readonly object _prepareLock = new();
    private string _folder = "";
    private bool _subfolders;
    private string? _projectId;
    // Set when the state file exists but couldn't be read, which makes Save() stand down (see StateFile).
    private bool _unreadable;

    public DefaultFolderStore(ProjectStore projects, ILogger<DefaultFolderStore> log)
    {
        _projects = projects;
        _log = log;
        _file = AppDataFolder.PathFor("default-folder.json");
        Load();
    }

    /// <summary>Where sessions go when nothing is set: a "Hangar" folder in the user's profile.</summary>
    public static string Fallback =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Hangar");

    public DefaultFolderState State()
    {
        lock (_lock) return Snapshot();
    }

    /// <summary>
    /// Change the folder and/or the subfolder switch; a null field leaves that one as it was, and an empty
    /// folder goes back to <see cref="Fallback"/>. Throws <see cref="ArgumentException"/> for a folder that
    /// isn't a full path. The folder needn't exist yet: it is made the first time it is used.
    /// </summary>
    public DefaultFolderState Update(string? folder, bool? subfolders)
    {
        lock (_lock)
        {
            if (folder is not null)
            {
                var clean = folder.Trim();
                if (clean.Length > 0)
                {
                    if (!Path.IsPathFullyQualified(clean))
                        throw new ArgumentException("The default folder must be a full path, like C:\\Users\\me\\Hangar.");
                    clean = Path.TrimEndingDirectorySeparator(Path.GetFullPath(clean));
                }
                _folder = clean;
            }
            if (subfolders is { } s) _subfolders = s;
            Save();
            return Snapshot();
        }
    }

    /// <summary>
    /// Make the folder for a new session: the default folder, made if it isn't there, linked to the
    /// "Default folder" project (made if there is none), and with <see cref="DefaultFolderState.Subfolders"/>
    /// on, a new subfolder in it named from today's date and the first words of <paramref name="prompt"/>.
    /// Throws what making the folder threw.
    /// </summary>
    public PreparedFolder Prepare(string? prompt)
    {
        // One at a time: two first sends at once (two tabs, two devices) would otherwise each make a
        // "Default folder" project, or both take the same new subfolder name.
        lock (_prepareLock) return PrepareLocked(prompt);
    }

    private PreparedFolder PrepareLocked(string? prompt)
    {
        string root;
        bool subfolders;
        lock (_lock)
        {
            root = Effective();
            subfolders = _subfolders;
        }
        Directory.CreateDirectory(root);
        var projectId = EnsureProject(root);
        if (!subfolders) return new PreparedFolder(root, projectId);

        var stem = DateTime.Now.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        var slug = Slug(prompt);
        if (slug.Length > 0) stem += "-" + slug;
        // CreateDirectory succeeds on a folder that is already there, so a name is only taken once it is
        // known to be new; a second session started with the same words the same day gets "-2".
        for (var n = 1; n < 1000; n++)
        {
            var path = Path.Combine(root, n == 1 ? stem : $"{stem}-{n}");
            if (Directory.Exists(path) || File.Exists(path)) continue;
            Directory.CreateDirectory(path);
            return new PreparedFolder(path, projectId);
        }
        throw new IOException($"No free folder name for \"{stem}\" in {root}.");
    }

    /// <summary>
    /// The project the default folder is in: the one that already links it, else the "Default folder"
    /// project, made if it has gone or was never there. Null only when projects are at capacity.
    /// </summary>
    /// <remarks>
    /// Only a project this store made is remembered as the "Default folder" one. A folder the user put
    /// into a project of their own stays theirs: remembering that project would have the message box
    /// treat it as the default folder's, and file the next default folder into it when that changes.
    /// </remarks>
    private string? EnsureProject(string root)
    {
        var projects = _projects.List();
        if (ProjectMembership.ForDirectory(projects, root) is { } owner) return owner.Id;

        string? id;
        lock (_lock) id = _projectId;
        if (id is not null && projects.Any(p => p.Id == id))
        {
            _projects.AddFolder(id, root);
            return id;
        }
        var after = _projects.Create(ProjectName, null, [root], ProjectIcon);
        var made = after is null ? null : ProjectMembership.ForDirectory(after, root);
        return made is null ? null : Remember(made.Id);
    }

    private string Remember(string projectId)
    {
        lock (_lock)
        {
            if (_projectId != projectId)
            {
                _projectId = projectId;
                Save();
            }
        }
        return projectId;
    }

    /// <summary>
    /// The first few words of a message as a folder name: letters and digits of any script, lower case,
    /// joined by "-", cut at a word near <see cref="MaxSlugLength"/>. "" when there are none.
    /// </summary>
    public static string Slug(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return "";
        var slug = new StringBuilder();
        var count = 0;
        foreach (Match m in Words.Matches(text))
        {
            var word = m.Value.ToLowerInvariant();
            if (slug.Length == 0 && word.Length > MaxSlugLength) return word[..MaxSlugLength];
            if (count == 6 || slug.Length + 1 + word.Length > MaxSlugLength) break;
            if (slug.Length > 0) slug.Append('-');
            slug.Append(word);
            count++;
        }
        return slug.ToString();
    }

    private string Effective() => _folder.Length > 0 ? _folder : Fallback;

    private DefaultFolderState Snapshot() => new(_folder, Effective(), _subfolders, LiveProjectId());

    /// <summary>The remembered project, while it still exists.</summary>
    private string? LiveProjectId() =>
        _projectId is { } id && _projects.List().Any(p => p.Id == id) ? id : null;

    private sealed record Persisted(string? Folder, bool Subfolders, string? ProjectId);

    private void Load()
    {
        try
        {
            if (!File.Exists(_file)) return;
            var p = JsonSerializer.Deserialize<Persisted>(
                File.ReadAllText(_file), new JsonSerializerOptions(JsonSerializerDefaults.Web));
            if (p is null) return;
            _folder = p.Folder?.Trim() ?? "";
            _subfolders = p.Subfolders;
            _projectId = string.IsNullOrWhiteSpace(p.ProjectId) ? null : p.ProjectId;
        }
        catch (Exception ex) when (StateFile.IsAccessFailure(ex))
        {
            _log.LogWarning(ex, "Could not read the default folder from {File}; it will not be written this run", _file);
            _unreadable = true;
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Could not load the default folder from {File}; setting it aside", _file);
            _unreadable = !StateFile.SetAside(_file, _log, "default folder");
        }
    }

    private void Save()
    {
        if (_unreadable)
        {
            _log.LogDebug("Not writing the default folder: {File} could not be read at startup", _file);
            return;
        }
        try
        {
            StateFile.Write(_file, JsonSerializer.Serialize(
                new Persisted(_folder, _subfolders, _projectId),
                new JsonSerializerOptions(JsonSerializerDefaults.Web) { WriteIndented = true }));
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Could not persist the default folder to {File}", _file);
        }
    }
}
