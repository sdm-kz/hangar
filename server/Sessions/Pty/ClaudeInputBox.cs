using System.Text;
using System.Text.RegularExpressions;
using Hangar.Pty;

namespace Hangar.Server.Sessions.Pty;

/// <summary>
/// Claude Code's input box, read off the screen: whether something has been typed into it and not
/// sent, and how many shells the footer under it says are still running. The sidebar marks a session
/// with a draft, so a half-written prompt left in one session is not forgotten while you work in
/// another; and one whose turn is over but whose shells are not, so it doesn't read as finished.
/// </summary>
/// <remarks>
/// <para>The box is the rows between the last two horizontal rules on the screen, the first of
/// them starting with the prompt character:</para>
/// <code>
/// ────────────────────────────
/// ❯ let's plan new feature
///   it should allow to run
/// ────────────────────────────
///   ⏵⏵ auto mode on
/// </code>
/// <para>Read with the pens, not as text, because an empty box is not empty: it shows a placeholder
/// (<c>Try "refactor &lt;filepath&gt;"</c>) or a prompt Claude suggests you send next, which plain text
/// cannot tell from the same words typed in. Claude draws those dim or in a grey of its own, and what
/// you type in the plain pen, so a draft is any visible character in the box that is neither. Inverse
/// cells are skipped too: a TUI that paints its own cursor does so in inverse, sometimes on the first
/// letter of the placeholder.</para>
/// <para>Best-effort, like every screen reading. While a dialog has replaced the box (a permission
/// prompt) there is no box to read, and a draft behind it reads as none until the box comes back.</para>
/// </remarks>
internal static class ClaudeInputBox
{
    private const int Rule = '─';

    // The prompt character: ❯ now, > in older versions, ! in bash mode.
    private static bool IsPrompt(int rune) => rune is '❯' or '>' or '!';

    // What the footer under the box counts, the work Claude started and left running when its turn
    // ended: "⏵⏵ auto mode on · 2 shells".
    private static readonly Regex BackgroundCount =
        new(@"(?<!\S)(\d+) (?:shells?|background tasks?)\b", RegexOptions.CultureInvariant);

    public static bool HasDraft(ScreenModel screen)
    {
        if (FindBox(screen) is not var (top, bottom)) return false;

        // Past the two columns every line of the box starts with: the prompt and its gap on the first,
        // the indent that lines the rest up under it.
        for (var y = top + 1; y < bottom; y++)
            for (var x = 2; x < screen.Cols; x++)
            {
                var cell = screen.CellAt(x, y);
                if (cell.IsBlank || cell.IsWideTail) continue;
                if ((cell.Pen.Flags & (Pen.Dim | Pen.Inverse | Pen.Invisible)) != 0) continue;
                if (IsGrey(cell.Pen.Fg)) continue;
                return true;
            }
        return false;
    }

    // A mid grey set explicitly, in any of the spellings a colour has: the suggested prompt comes as
    // 38;2;95;95;95 with no dim attribute. Near-black and near-white don't count: a theme can use those
    // for ordinary text.
    private static bool IsGrey(int color)
    {
        if (color < 0) return false; // the terminal's default: what typed text is drawn in
        if ((color & Pen.TrueColor) != 0)
        {
            int r = (color >> 16) & 0xFF, g = (color >> 8) & 0xFF, b = color & 0xFF;
            return r == g && g == b && r is >= 0x40 and <= 0xC0;
        }
        // Bright black, and the same span of the 256-colour palette's grey ramp (8 + 10 per step).
        return color == 8 || color is >= 238 and <= 250;
    }

    /// <summary>
    /// How many shells (or other background tasks) Claude says are still running, read off the footer
    /// under the box. Null when there is no box to read — behind a dialog, or Claude's own list of its
    /// shells — which says nothing about them either way.
    /// </summary>
    public static int? BackgroundTasks(ScreenModel screen)
    {
        if (FindBox(screen) is not var (_, bottom)) return null;
        var total = 0;
        for (var y = bottom + 1; y < screen.Rows; y++)
            foreach (Match m in BackgroundCount.Matches(RowText(screen, y)))
                if (int.TryParse(m.Groups[1].Value, out var n)) total += n;
        return total;
    }

    /// <summary>
    /// Whether the turn ended with you pressing Esc: the last thing above the box is Claude's
    /// <c>⎿ Interrupted · What should Claude do instead?</c>. No hook fires for that (<c>Stop</c> is
    /// documented not to run on a user interrupt), so this is the only word that the turn is over.
    /// A turn running again puts its spinner line between that notice and the box, so an old notice
    /// further up never reads as the current one.
    /// </summary>
    public static bool Interrupted(ScreenModel screen)
    {
        if (FindBox(screen) is not var (top, _)) return false;
        for (var y = top - 1; y >= 0; y--)
        {
            var text = RowText(screen, y).Trim();
            if (text.Length == 0) continue;
            return text.TrimStart('⎿', ' ').StartsWith("Interrupted", StringComparison.Ordinal);
        }
        return false;
    }

    // How far above the box a turn's spinner line can sit: Claude draws its task list between the two.
    private const int SpinnerReach = 15;

    /// <summary>
    /// Whether Claude is sitting at its prompt rather than in a turn: the box is up, and no spinner line
    /// (<c>✻ Thinking… (12s · esc to interrupt)</c>) is drawn in the rows above it. A dialog in place of
    /// the box reads as not idle, and so does the phrase quoted anywhere near the box — both of which
    /// only ever err towards leaving a turn running. A narrow screen can drop the phrase from a real
    /// spinner line, so this is never the only witness: see <c>SessionManager.EndTurnSeenOnScreen</c>.
    /// </summary>
    public static bool Idle(ScreenModel screen)
    {
        if (FindBox(screen) is not var (top, _)) return false;
        for (var y = top - 1; y >= Math.Max(0, top - SpinnerReach); y--)
            if (RowText(screen, y).Contains("esc to interrupt", StringComparison.OrdinalIgnoreCase)) return false;
        return true;
    }

    private static string RowText(ScreenModel screen, int y)
    {
        var line = new StringBuilder(screen.Cols);
        for (var x = 0; x < screen.Cols; x++)
        {
            var cell = screen.CellAt(x, y);
            if (cell.IsWideTail) continue;
            line.Append(cell.IsBlank ? " " : char.ConvertFromUtf32(cell.Rune));
        }
        return line.ToString();
    }

    // The box's top and bottom rules. The bottom one first, then the one above it: the box sits at the
    // foot of the screen, under anything in the transcript that happens to draw a rule of its own.
    private static (int Top, int Bottom)? FindBox(ScreenModel screen)
    {
        int bottom = -1, top = -1;
        for (var y = screen.Rows - 1; y >= 0; y--)
        {
            if (!IsRule(screen, y)) continue;
            if (bottom < 0) bottom = y;
            else { top = y; break; }
        }
        if (top < 0 || bottom - top < 2) return null;
        if (!IsPrompt(screen.CellAt(0, top + 1).Rune)) return null;
        return (top, bottom);
    }

    // A rule starts at the left edge and runs most of the way across. "Most", not "all": Claude can
    // set a label into its border, and a narrow screen leaves less of it to be rule.
    private static bool IsRule(ScreenModel screen, int y)
    {
        if (screen.CellAt(0, y).Rune != Rule) return false;
        var count = 0;
        for (var x = 0; x < screen.Cols; x++)
            if (screen.CellAt(x, y).Rune == Rule) count++;
        return count * 2 >= screen.Cols;
    }
}
