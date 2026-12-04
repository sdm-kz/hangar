using System.Text;
using System.Text.Json;

namespace Hangar.Server.Sessions;

/// <summary>
/// A JSON string's text from a Claude transcript, read so that one bad character can't stop the read.
///
/// <para>Claude Code cuts long tool output to a size, and the cut can fall inside an emoji: half of a
/// UTF-16 surrogate pair is left, written as <c>\ud83c</c> with no low half after it. That is valid JSON,
/// and <see cref="JsonDocument"/> parses it, but <see cref="JsonElement.GetString"/> throws on it — and a
/// chat that throws on one line of the transcript is a chat that never shows any of it. Here the half
/// is read as U+FFFD, the replacement character, and the rest of the text is kept.</para>
/// </summary>
internal static class JsonText
{
    /// <summary>The element's string, as <see cref="JsonElement.GetString"/> gives it, with any unpaired surrogate as U+FFFD.</summary>
    public static string? Get(JsonElement v)
    {
        try { return v.GetString(); }
        catch (InvalidOperationException) when (v.ValueKind == JsonValueKind.String)
        {
            return Lenient(v.GetRawText());
        }
    }

    /// <summary>
    /// A JSON string token (quotes included), unescaped by hand. The document parsed, so its escapes are
    /// well formed; only what they make may not be.
    /// </summary>
    internal static string Lenient(string raw)
    {
        var sb = new StringBuilder(raw.Length);
        for (var i = 1; i < raw.Length - 1; i++)
        {
            var c = raw[i];
            if (c != '\\')
            {
                sb.Append(c);
                continue;
            }
            c = raw[++i];
            switch (c)
            {
                case 'n': sb.Append('\n'); break;
                case 'r': sb.Append('\r'); break;
                case 't': sb.Append('\t'); break;
                case 'b': sb.Append('\b'); break;
                case 'f': sb.Append('\f'); break;
                case 'u':
                    sb.Append((char)Convert.ToUInt16(raw.Substring(i + 1, 4), 16));
                    i += 4;
                    break;
                default: sb.Append(c); break; // \" \\ \/
            }
        }
        for (var i = 0; i < sb.Length; i++)
        {
            if (char.IsHighSurrogate(sb[i]))
            {
                if (i + 1 < sb.Length && char.IsLowSurrogate(sb[i + 1])) i++;
                else sb[i] = '�';
            }
            else if (char.IsLowSurrogate(sb[i])) sb[i] = '�';
        }
        return sb.ToString();
    }
}
