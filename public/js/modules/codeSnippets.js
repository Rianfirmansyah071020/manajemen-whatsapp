function normalizeBaseUrl(origin) {
  return String(origin || 'http://localhost:3000').replace(/\/+$/, '');
}

function endpointUrl(origin) {
  return `${normalizeBaseUrl(origin)}/api/messages/send`;
}

function escapeSingleQuotedShell(str) {
  return String(str ?? '').replace(/'/g, "'\"'\"'");
}

function escapePhpSingleQuote(str) {
  return String(str ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function escapeJsSingleQuote(str) {
  return String(str ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n');
}

function escapeDoubleQuoteLiteral(str) {
  return JSON.stringify(String(str ?? ''));
}

function escapeJavaMultiLineJson(obj) {
  const lines = JSON.stringify(obj, null, 2).split('\n');
  return lines.map((line) => `      ${JSON.stringify(line)}`).join(' +\n      "\\n" +\n');
}

function toPythonRepr(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const nextPad = ' '.repeat(indent + 2);
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => `${nextPad}${toPythonRepr(v, indent + 2)}`).join(',\n');
    return `[\n${items},\n${pad}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return '{}';
  const rows = entries.map(([k, v]) => `${nextPad}${JSON.stringify(k)}: ${toPythonRepr(v, indent + 2)}`).join(',\n');
  return `{\n${rows},\n${pad}}`;
}

function toPhpArrayRepr(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const nextPad = ' '.repeat(indent + 2);
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return `'${escapePhpSingleQuote(value)}'`;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => `${nextPad}${toPhpArrayRepr(v, indent + 2)}`).join(',\n');
    return `[\n${items},\n${pad}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return '[]';
  const rows = entries
    .map(([k, v]) => `${nextPad}'${escapePhpSingleQuote(k)}' => ${toPhpArrayRepr(v, indent + 2)}`)
    .join(',\n');
  return `[\n${rows},\n${pad}]`;
}

function escapeRubySingleQuote(str) {
  return String(str ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function toRubyHashRepr(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const nextPad = ' '.repeat(indent + 2);
  if (value === null || value === undefined) return 'nil';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    if (/[\r\n]/.test(value)) {
      return JSON.stringify(value).replace(/#/g, '\\#');
    }
    return `'${escapeRubySingleQuote(value)}'`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => `${nextPad}${toRubyHashRepr(v, indent + 2)}`).join(',\n');
    return `[\n${items},\n${pad}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return '{}';
  const rows = entries
    .map(([k, v]) => `${nextPad}'${escapeRubySingleQuote(k)}' => ${toRubyHashRepr(v, indent + 2)}`)
    .join(',\n');
  return `{\n${rows},\n${pad}}`;
}

function escapeDartString(str) {
  return `'${String(str ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$/g, '\\$').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}'`;
}

function toDartMapRepr(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const nextPad = ' '.repeat(indent + 2);
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return escapeDartString(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => `${nextPad}${toDartMapRepr(v, indent + 2)}`).join(',\n');
    return `[\n${items},\n${pad}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return '{}';
  const rows = entries
    .map(([k, v]) => `${nextPad}${escapeDartString(k)}: ${toDartMapRepr(v, indent + 2)}`)
    .join(',\n');
  return `{\n${rows},\n${pad}}`;
}

function toGoRawOrQuotedString(text) {
  const raw = String(text ?? '');
  if (!raw.includes('`') && !raw.includes('\r')) {
    return `\`${raw}\``;
  }
  return JSON.stringify(raw);
}

function toCSharpVerbatimString(text) {
  const escaped = String(text ?? '').replace(/"/g, '""');
  return `@"${escaped}"`;
}

function toRustRawJsonLiteral(jsonText) {
  if (!jsonText.includes('"#')) {
    return `r#"${jsonText}"#`;
  }
  return JSON.stringify(jsonText);
}

function escapeKotlinString(str) {
  return JSON.stringify(String(str ?? '')).replace(/\$/g, '\\$');
}

function toKotlinRawOrEscapedJson(jsonText) {
  if (!jsonText.includes('"""') && !jsonText.includes('$') && !jsonText.includes('\r')) {
    const indented = jsonText
      .split('\n')
      .map((line) => `    ${line}`)
      .join('\n');
    return `"""\n${indented}\n  """.trimIndent()`;
  }
  return escapeKotlinString(jsonText);
}

function toSwiftRawJsonLiteral(jsonText) {
  if (!jsonText.includes('"""#') && !jsonText.includes('\r')) {
    return `#"""\n${jsonText}\n"""#`;
  }
  return JSON.stringify(jsonText).replace(/\\\(/g, '\\\\(');
}

function escapeSwiftQuoted(str) {
  return JSON.stringify(String(str ?? '')).replace(/\\\(/g, '\\\\(');
}

function escapeSwiftInner(str) {
  return JSON.stringify(String(str ?? '')).slice(1, -1).replace(/\\\(/g, '\\\\(');
}

function escapePowerShellSingleQuote(str) {
  return String(str ?? '').replace(/'/g, "''");
}

function toPowerShellHereStringOrSingle(jsonText) {
  if (!/\n['"]?@/m.test(jsonText) && !jsonText.includes('\r')) {
    return `@'\n${jsonText}\n'@`;
  }
  return `'${escapePowerShellSingleQuote(jsonText)}'`;
}

function resolveMultipartSpec(spec) {
  const fields = spec?.multipartFields || {};
  const files = Array.isArray(spec?.snippetFiles) ? spec.snippetFiles : [];
  const fieldName = files.length > 1 ? 'files' : 'file';
  return { fields, files, fieldName };
}

export const SNIPPET_LANGUAGES = [
  {
    id: 'curl',
    tabId: 'tabSnippetCurl',
    shortLabel: 'cURL',
    title: 'cURL (CLI)',
    runtimeHint: 'CLI standar Linux / macOS / Git Bash',
    generateJson({ origin, apiKey, bodyObj }) {
      const compactJson = escapeSingleQuotedShell(JSON.stringify(bodyObj));
      return `curl -X POST "${endpointUrl(origin)}" \\\n  -H "Content-Type: application/json" \\\n  -H "X-API-Key: ${escapeSingleQuotedShell(apiKey)}" \\\n  -d '${compactJson}'`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldFlags = Object.entries(fields)
        .map(([k, v]) => `  -F '${escapeSingleQuotedShell(`${k}=${v}`)}'`)
        .join(' \\\n');
      const fileFlags = files
        .map((f) => {
          const mimePart = f.type ? `;type=${f.type}` : '';
          return `  -F '${escapeSingleQuotedShell(`${fieldName}=@./${f.name}${mimePart}`)}'`;
        })
        .join(' \\\n');
      return `curl -X POST "${endpointUrl(origin)}" \\\n  -H "X-API-Key: ${escapeSingleQuotedShell(apiKey)}" \\\n${fieldFlags} \\\n${fileFlags}`;
    },
  },
  {
    id: 'node',
    tabId: 'tabSnippetNode',
    shortLabel: 'Node.js',
    title: 'Node.js (Fetch)',
    runtimeHint: 'Node.js 20+ native fetch (tanpa paket npm)',
    generateJson({ origin, apiKey, bodyObj }) {
      const jsonPretty = JSON.stringify(bodyObj, null, 2).replace(/\n/g, '\n  ');
      return `const res = await fetch('${escapeJsSingleQuote(endpointUrl(origin))}', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-API-Key': '${escapeJsSingleQuote(apiKey)}'
  },
  body: JSON.stringify(${jsonPretty})
});
console.log(await res.json());`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const appends = Object.entries(fields)
        .map(([k, v]) => `form.append('${escapeJsSingleQuote(k)}', '${escapeJsSingleQuote(v)}');`)
        .join('\n');
      const fileLines = files
        .map(
          (f) =>
            `form.append('${fieldName}', await openAsBlob('./${escapeJsSingleQuote(f.name)}', { type: '${escapeJsSingleQuote(f.type || 'application/octet-stream')}' }), '${escapeJsSingleQuote(f.name)}');`
        )
        .join('\n');
      return `import { openAsBlob } from 'node:fs';

const form = new FormData();
${appends}
${fileLines}

const res = await fetch('${escapeJsSingleQuote(endpointUrl(origin))}', {
  method: 'POST',
  headers: { 'X-API-Key': '${escapeJsSingleQuote(apiKey)}' },
  body: form
});
console.log(await res.json());`;
    },
  },
  {
    id: 'php',
    tabId: 'tabSnippetPhp',
    shortLabel: 'PHP',
    title: 'PHP (cURL)',
    runtimeHint: 'PHP 8+ dengan ekstensi ext-curl',
    generateJson({ origin, apiKey, bodyObj }) {
      return `$ch = curl_init('${escapePhpSingleQuote(endpointUrl(origin))}');
curl_setopt_array($ch, [
  CURLOPT_POST => true,
  CURLOPT_RETURNTRANSFER => true,
  CURLOPT_HTTPHEADER => [
    'Content-Type: application/json',
    'X-API-Key: ${escapePhpSingleQuote(apiKey)}'
  ],
  CURLOPT_POSTFIELDS => json_encode(${toPhpArrayRepr(bodyObj, 2)})
]);
$response = curl_exec($ch);
curl_close($ch);`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const rows = Object.entries(fields).map(
        ([k, v]) => `  '${escapePhpSingleQuote(k)}' => '${escapePhpSingleQuote(v)}'`
      );
      files.forEach((f, idx) => {
        const phpKey = files.length > 1 ? `${fieldName}[${idx}]` : fieldName;
        rows.push(
          `  '${escapePhpSingleQuote(phpKey)}' => new CURLFile('${escapePhpSingleQuote(f.name)}', '${escapePhpSingleQuote(f.type || 'application/octet-stream')}', '${escapePhpSingleQuote(f.name)}')`
        );
      });
      return `$ch = curl_init('${escapePhpSingleQuote(endpointUrl(origin))}');
curl_setopt_array($ch, [
  CURLOPT_POST => true,
  CURLOPT_RETURNTRANSFER => true,
  CURLOPT_HTTPHEADER => ['X-API-Key: ${escapePhpSingleQuote(apiKey)}'],
  CURLOPT_POSTFIELDS => [
${rows.join(',\n')}
  ]
]);
$response = curl_exec($ch);
curl_close($ch);`;
    },
  },
  {
    id: 'python',
    tabId: 'tabSnippetPython',
    shortLabel: 'Python',
    title: 'Python (requests)',
    runtimeHint: 'pip install requests',
    generateJson({ origin, apiKey, bodyObj }) {
      return `import requests

res = requests.post(
  ${JSON.stringify(endpointUrl(origin))},
  headers={"X-API-Key": ${JSON.stringify(apiKey)}},
  json=${toPythonRepr(bodyObj, 2)},
  timeout=30
)
print(res.json())`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const dataRows = Object.entries(fields)
        .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(String(v))}`)
        .join(',\n');
      const fileRows = files
        .map(
          (f) =>
            `  (${JSON.stringify(fieldName)}, (${JSON.stringify(f.name)}, open(${JSON.stringify(`./${f.name}`)}, "rb"), ${JSON.stringify(f.type || 'application/octet-stream')}))`
        )
        .join(',\n');
      return `import requests

res = requests.post(
  ${JSON.stringify(endpointUrl(origin))},
  headers={"X-API-Key": ${JSON.stringify(apiKey)}},
  data={
${dataRows}
  },
  files=[
${fileRows}
  ],
  timeout=30
)
print(res.json())`;
    },
  },
  {
    id: 'go',
    tabId: 'tabSnippetGo',
    shortLabel: 'Go',
    title: 'Go / Golang (net/http)',
    runtimeHint: 'Stdlib Go 1.18+ (tanpa dependensi eksternal)',
    generateJson({ origin, apiKey, bodyObj }) {
      const jsonPretty = JSON.stringify(bodyObj, null, 2);
      return `package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"time"
)

func main() {
	payload := []byte(${toGoRawOrQuotedString(jsonPretty)})
	req, err := http.NewRequest("POST", ${JSON.stringify(endpointUrl(origin))}, bytes.NewBuffer(payload))
	if err != nil {
		panic(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-API-Key", ${JSON.stringify(apiKey)})

	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(resp.Body)
	fmt.Println(resp.StatusCode, string(body))
}`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldWrites = Object.entries(fields)
        .map(([k, v]) => `\t_ = writer.WriteField(${JSON.stringify(k)}, ${JSON.stringify(String(v))})`)
        .join('\n');
      const fileWrites = files
        .map((f, idx) => {
          const fileVar = `f${idx + 1}`;
          const partVar = `p${idx + 1}`;
          return `\t${fileVar}, err := os.Open(${JSON.stringify(`./${f.name}`)})
\tif err != nil {
\t\tpanic(err)
\t}
\tdefer ${fileVar}.Close()
\t${partVar}, _ := writer.CreateFormFile(${JSON.stringify(fieldName)}, filepath.Base(${fileVar}.Name()))
\t_, _ = io.Copy(${partVar}, ${fileVar})`;
        })
        .join('\n');
      return `package main

import (
	"bytes"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func main() {
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
${fieldWrites}
${fileWrites}
	_ = writer.Close()

	req, err := http.NewRequest("POST", ${JSON.stringify(endpointUrl(origin))}, &buf)
	if err != nil {
		panic(err)
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("X-API-Key", ${JSON.stringify(apiKey)})

	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(resp.Body)
	fmt.Println(resp.StatusCode, string(body))
}`;
    },
  },
  {
    id: 'java',
    tabId: 'tabSnippetJava',
    shortLabel: 'Java',
    title: 'Java (java.net.http.HttpClient)',
    runtimeHint: 'Java 11+ Stdlib (tanpa library pihak ketiga)',
    generateJson({ origin, apiKey, bodyObj }) {
      return `import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

public class WaGatewayClient {
  public static void main(String[] args) throws Exception {
    String jsonBody =
${escapeJavaMultiLineJson(bodyObj)};

    HttpClient client = HttpClient.newBuilder()
      .connectTimeout(Duration.ofSeconds(15))
      .build();

    HttpRequest request = HttpRequest.newBuilder()
      .uri(URI.create(${JSON.stringify(endpointUrl(origin))}))
      .timeout(Duration.ofSeconds(30))
      .header("Content-Type", "application/json")
      .header("X-API-Key", ${JSON.stringify(apiKey)})
      .POST(HttpRequest.BodyPublishers.ofString(jsonBody))
      .build();

    HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
    System.out.println(response.statusCode() + " " + response.body());
  }
}`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldCalls = Object.entries(fields)
        .map(([k, v]) => `    appendField(out, boundary, ${JSON.stringify(k)}, ${JSON.stringify(String(v))});`)
        .join('\n');
      const fileCalls = files
        .map(
          (f) =>
            `    appendFile(out, boundary, ${JSON.stringify(fieldName)}, Path.of(${JSON.stringify(`./${f.name}`)}), ${JSON.stringify(f.type || 'application/octet-stream')});`
        )
        .join('\n');
      return `import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;

public class WaGatewayMultipartClient {
  public static void main(String[] args) throws Exception {
    String boundary = "----WaGwBoundary" + UUID.randomUUID().toString().replace("-", "");
    ByteArrayOutputStream out = new ByteArrayOutputStream();
${fieldCalls}
${fileCalls}
    out.write(("--" + boundary + "--\\r\\n").getBytes(StandardCharsets.UTF_8));

    HttpClient client = HttpClient.newHttpClient();
    HttpRequest request = HttpRequest.newBuilder()
      .uri(URI.create(${JSON.stringify(endpointUrl(origin))}))
      .header("Content-Type", "multipart/form-data; boundary=" + boundary)
      .header("X-API-Key", ${JSON.stringify(apiKey)})
      .POST(HttpRequest.BodyPublishers.ofByteArray(out.toByteArray()))
      .build();

    HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
    System.out.println(response.statusCode() + " " + response.body());
  }

  private static void appendField(ByteArrayOutputStream out, String boundary, String name, String value) throws Exception {
    String part = "--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"" + name + "\\"\\r\\n\\r\\n" + value + "\\r\\n";
    out.write(part.getBytes(StandardCharsets.UTF_8));
  }

  private static void appendFile(ByteArrayOutputStream out, String boundary, String field, Path path, String mime) throws Exception {
    String header = "--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"" + field + "\\"; filename=\\"" +
      path.getFileName() + "\\"\\r\\nContent-Type: " + mime + "\\r\\n\\r\\n";
    out.write(header.getBytes(StandardCharsets.UTF_8));
    out.write(Files.readAllBytes(path));
    out.write("\\r\\n".getBytes(StandardCharsets.UTF_8));
  }
}`;
    },
  },
  {
    id: 'ruby',
    tabId: 'tabSnippetRuby',
    shortLabel: 'Ruby',
    title: 'Ruby (net/http)',
    runtimeHint: 'Ruby 2.7+ Stdlib (tanpa gem tambahan)',
    generateJson({ origin, apiKey, bodyObj }) {
      return `require 'net/http'
require 'json'
require 'uri'

uri = URI.parse('${escapeRubySingleQuote(endpointUrl(origin))}')
req = Net::HTTP::Post.new(uri)
req['Content-Type'] = 'application/json'
req['X-API-Key'] = '${escapeRubySingleQuote(apiKey)}'
req.body = JSON.generate(${toRubyHashRepr(bodyObj, 0).replace(/\n/g, '\n')})

res = Net::HTTP.start(uri.hostname, uri.port, use_ssl: uri.scheme == 'https') do |http|
  http.open_timeout = 10
  http.read_timeout = 30
  http.request(req)
end

puts "#{res.code} #{res.body}"`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldPairs = Object.entries(fields).map(
        ([k, v]) => `  ['${escapeRubySingleQuote(k)}', '${escapeRubySingleQuote(v)}']`
      );
      const fileOpeners = files
        .map((f, idx) => `file_${idx + 1} = File.open('${escapeRubySingleQuote(`./${f.name}`)}', 'rb')`)
        .join('\n');
      const fileClosers = files.map((_, idx) => `file_${idx + 1}&.close`).join('\n');
      const filePairs = files.map(
        (f, idx) =>
          `  ['${escapeRubySingleQuote(fieldName)}', file_${idx + 1}, { filename: '${escapeRubySingleQuote(f.name)}', content_type: '${escapeRubySingleQuote(f.type || 'application/octet-stream')}' }]`
      );
      return `require 'net/http'
require 'uri'

uri = URI.parse('${escapeRubySingleQuote(endpointUrl(origin))}')
req = Net::HTTP::Post.new(uri)
req['X-API-Key'] = '${escapeRubySingleQuote(apiKey)}'
${fileOpeners}

form_data = [
${[...fieldPairs, ...filePairs].join(',\n')}
]
req.set_form(form_data, 'multipart/form-data')

res = Net::HTTP.start(uri.hostname, uri.port, use_ssl: uri.scheme == 'https') do |http|
  http.request(req)
ensure
  ${fileClosers.replace(/\n/g, '\n  ')}
end

puts "#{res.code} #{res.body}"`;
    },
  },
  {
    id: 'dotnet',
    tabId: 'tabSnippetDotnet',
    shortLabel: 'C# (.NET)',
    title: 'C# / .NET (HttpClient)',
    runtimeHint: '.NET 6 / 8+ Stdlib (System.Net.Http)',
    generateJson({ origin, apiKey, bodyObj }) {
      const jsonPretty = JSON.stringify(bodyObj, null, 2);
      return `using System;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;

using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
client.DefaultRequestHeaders.Add("X-API-Key", ${JSON.stringify(apiKey)});

var json = ${toCSharpVerbatimString(jsonPretty)};

using var content = new StringContent(json, Encoding.UTF8, "application/json");
var response = await client.PostAsync(${JSON.stringify(endpointUrl(origin))}, content);
var result = await response.Content.ReadAsStringAsync();
Console.WriteLine($"{(int)response.StatusCode} {result}");`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldAdds = Object.entries(fields)
        .map(([k, v]) => `form.Add(new StringContent(${JSON.stringify(String(v))}), ${JSON.stringify(k)});`)
        .join('\n');
      const fileAdds = files
        .map(
          (f, idx) => `var fileStream${idx + 1} = File.OpenRead(${JSON.stringify(`./${f.name}`)});
var fileContent${idx + 1} = new StreamContent(fileStream${idx + 1});
fileContent${idx + 1}.Headers.ContentType = MediaTypeHeaderValue.Parse(${JSON.stringify(f.type || 'application/octet-stream')});
form.Add(fileContent${idx + 1}, ${JSON.stringify(fieldName)}, ${JSON.stringify(f.name)});`
        )
        .join('\n');
      return `using System;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;

using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
client.DefaultRequestHeaders.Add("X-API-Key", ${JSON.stringify(apiKey)});

using var form = new MultipartFormDataContent();
${fieldAdds}
${fileAdds}

var response = await client.PostAsync(${JSON.stringify(endpointUrl(origin))}, form);
Console.WriteLine(await response.Content.ReadAsStringAsync());`;
    },
  },
  {
    id: 'dart',
    tabId: 'tabSnippetDart',
    shortLabel: 'Flutter / Dart',
    title: 'Flutter / Dart (package:http)',
    runtimeHint: 'flutter pub add http',
    generateJson({ origin, apiKey, bodyObj }) {
      return `import 'dart:convert';
import 'package:http/http.dart' as http;

Future<void> sendWhatsAppMessage() async {
  final uri = Uri.parse(${escapeDartString(endpointUrl(origin))});
  final payload = ${toDartMapRepr(bodyObj, 2)};

  final res = await http
      .post(
        uri,
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': ${escapeDartString(apiKey)},
        },
        body: jsonEncode(payload),
      )
      .timeout(const Duration(seconds: 30));

  print('\${res.statusCode} \${res.body}');
}`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldAssigns = Object.entries(fields)
        .map(([k, v]) => `    ..fields[${escapeDartString(k)}] = ${escapeDartString(String(v))}`)
        .join('\n');
      const fileAdds = files
        .map(
          (f) => `  request.files.add(await http.MultipartFile.fromPath(
    ${escapeDartString(fieldName)},
    ${escapeDartString(`./${f.name}`)},
    filename: ${escapeDartString(f.name)},
  ));`
        )
        .join('\n');
      return `import 'package:http/http.dart' as http;

Future<void> sendWhatsAppFile() async {
  final uri = Uri.parse(${escapeDartString(endpointUrl(origin))});
  final request = http.MultipartRequest('POST', uri)
    ..headers['X-API-Key'] = ${escapeDartString(apiKey)}
${fieldAssigns};

${fileAdds}

  final streamed = await request.send();
  final body = await streamed.stream.bytesToString();
  print('\${streamed.statusCode} \$body');
}`;
    },
  },
  {
    id: 'rust',
    tabId: 'tabSnippetRust',
    shortLabel: 'Rust',
    title: 'Rust (reqwest)',
    runtimeHint: 'cargo add reqwest --features blocking,json,multipart serde_json',
    generateJson({ origin, apiKey, bodyObj }) {
      const jsonPretty = JSON.stringify(bodyObj, null, 2);
      return `use reqwest::blocking::Client;
use serde_json::Value;
use std::time::Duration;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let payload: Value = serde_json::from_str(${toRustRawJsonLiteral(jsonPretty)})?;

    let client = Client::builder().timeout(Duration::from_secs(30)).build()?;
    let res = client
        .post(${JSON.stringify(endpointUrl(origin))})
        .header("X-API-Key", ${JSON.stringify(apiKey)})
        .json(&payload)
        .send()?;

    println!("{} {}", res.status(), res.text()?);
    Ok(())
}`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const textChain = Object.entries(fields)
        .map(([k, v]) => `        .text(${JSON.stringify(k)}, ${JSON.stringify(String(v))})`)
        .join('\n');
      const fileChain = files
        .map((f) => `    form = form.file(${JSON.stringify(fieldName)}, ${JSON.stringify(`./${f.name}`)})?;`)
        .join('\n');
      return `use reqwest::blocking::{multipart, Client};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut form = multipart::Form::new()
${textChain};
${fileChain}

    let res = Client::new()
        .post(${JSON.stringify(endpointUrl(origin))})
        .header("X-API-Key", ${JSON.stringify(apiKey)})
        .multipart(form)
        .send()?;

    println!("{} {}", res.status(), res.text()?);
    Ok(())
}`;
    },
  },
  {
    id: 'kotlin',
    tabId: 'tabSnippetKotlin',
    shortLabel: 'Kotlin',
    title: 'Kotlin (OkHttp 4)',
    runtimeHint: 'implementation("com.squareup.okhttp3:okhttp:4.12.0")',
    generateJson({ origin, apiKey, bodyObj }) {
      const jsonPretty = JSON.stringify(bodyObj, null, 2);
      return `import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

fun main() {
  val jsonBody = ${toKotlinRawOrEscapedJson(jsonPretty)}

  val client = OkHttpClient()
  val request = Request.Builder()
    .url(${escapeKotlinString(endpointUrl(origin))})
    .addHeader("X-API-Key", ${escapeKotlinString(apiKey)})
    .post(jsonBody.toRequestBody("application/json; charset=utf-8".toMediaType()))
    .build()

  client.newCall(request).execute().use { res ->
    println("\${res.code} \${res.body?.string().orEmpty()}")
  }
}`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldParts = Object.entries(fields)
        .map(([k, v]) => `    .addFormDataPart(${escapeKotlinString(k)}, ${escapeKotlinString(String(v))})`)
        .join('\n');
      const fileParts = files
        .map(
          (f) => `    .addFormDataPart(
      ${escapeKotlinString(fieldName)},
      ${escapeKotlinString(f.name)},
      File(${escapeKotlinString(`./${f.name}`)}).asRequestBody(${escapeKotlinString(f.type || 'application/octet-stream')}.toMediaType())
    )`
        )
        .join('\n');
      return `import java.io.File
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody

fun main() {
  val body = MultipartBody.Builder()
    .setType(MultipartBody.FORM)
${fieldParts}
${fileParts}
    .build()

  val request = Request.Builder()
    .url(${escapeKotlinString(endpointUrl(origin))})
    .addHeader("X-API-Key", ${escapeKotlinString(apiKey)})
    .post(body)
    .build()

  OkHttpClient().newCall(request).execute().use { res ->
    println("\${res.code} \${res.body?.string().orEmpty()}")
  }
}`;
    },
  },
  {
    id: 'swift',
    tabId: 'tabSnippetSwift',
    shortLabel: 'Swift',
    title: 'Swift (URLSession)',
    runtimeHint: 'Swift 5+ Foundation (iOS / macOS)',
    generateJson({ origin, apiKey, bodyObj }) {
      const jsonPretty = JSON.stringify(bodyObj, null, 2);
      return `import Foundation

let url = URL(string: ${JSON.stringify(endpointUrl(origin))})!
var request = URLRequest(url: url)
request.httpMethod = "POST"
request.timeoutInterval = 30
request.setValue("application/json", forHTTPHeaderField: "Content-Type")
request.setValue(${JSON.stringify(apiKey)}, forHTTPHeaderField: "X-API-Key")

let jsonString = ${toSwiftRawJsonLiteral(jsonPretty)}
request.httpBody = jsonString.data(using: .utf8)

let task = URLSession.shared.dataTask(with: request) { data, response, error in
    if let error = error { print("Error:", error); return }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    print(status, String(data: data ?? Data(), encoding: .utf8) ?? "")
}
task.resume()`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldAppends = Object.entries(fields)
        .map(
          ([k, v]) => `body.append("--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"${escapeSwiftInner(k)}\\"\\r\\n\\r\\n".data(using: .utf8)!)
body.append(${escapeSwiftQuoted(`${String(v)}\r\n`)}.data(using: .utf8)!)`
        )
        .join('\n');
      const fileAppends = files
        .map(
          (f, idx) => `let fileData${idx + 1} = try Data(contentsOf: URL(fileURLWithPath: ${escapeSwiftQuoted(`./${f.name}`)}))
body.append("--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"${escapeSwiftInner(fieldName)}\\"; filename=\\"${escapeSwiftInner(f.name)}\\"\\r\\nContent-Type: ${escapeSwiftInner(f.type || 'application/octet-stream')}\\r\\n\\r\\n".data(using: .utf8)!)
body.append(fileData${idx + 1})
body.append("\\r\\n".data(using: .utf8)!)`
        )
        .join('\n');
      return `import Foundation

let boundary = "Boundary-\\(UUID().uuidString)"
var body = Data()
${fieldAppends}
${fileAppends}
body.append("--\\(boundary)--\\r\\n".data(using: .utf8)!)

var request = URLRequest(url: URL(string: ${JSON.stringify(endpointUrl(origin))})!)
request.httpMethod = "POST"
request.setValue("multipart/form-data; boundary=\\(boundary)", forHTTPHeaderField: "Content-Type")
request.setValue(${JSON.stringify(apiKey)}, forHTTPHeaderField: "X-API-Key")
request.httpBody = body

URLSession.shared.dataTask(with: request) { data, _, _ in
    print(String(data: data ?? Data(), encoding: .utf8) ?? "")
}.resume()`;
    },
  },
  {
    id: 'powershell',
    tabId: 'tabSnippetPowerShell',
    shortLabel: 'PowerShell',
    title: 'PowerShell (Invoke-RestMethod)',
    runtimeHint: 'Windows PowerShell 5.1 (JSON) / PowerShell 7+ (-Form)',
    generateJson({ origin, apiKey, bodyObj }) {
      const jsonPretty = JSON.stringify(bodyObj, null, 2);
      return `$headers = @{
  'X-API-Key'    = '${escapePowerShellSingleQuote(apiKey)}'
  'Content-Type' = 'application/json; charset=utf-8'
}

$jsonBody = ${toPowerShellHereStringOrSingle(jsonPretty)}

$response = Invoke-RestMethod \`
  -Uri '${escapePowerShellSingleQuote(endpointUrl(origin))}' \`
  -Method Post \`
  -Headers $headers \`
  -Body $jsonBody

$response | ConvertTo-Json -Depth 10`;
    },
    generateMultipart({ origin, apiKey, spec }) {
      const { fields, files, fieldName } = resolveMultipartSpec(spec);
      const fieldRows = Object.entries(fields)
        .map(([k, v]) => `  '${escapePowerShellSingleQuote(k)}' = '${escapePowerShellSingleQuote(String(v))}'`)
        .join('\n');
      const fileEntry =
        files.length <= 1
          ? `  '${escapePowerShellSingleQuote(fieldName)}' = Get-Item -Path '${escapePowerShellSingleQuote(`./${files[0]?.name || 'dokumen-pasien.pdf'}`)}'`
          : `  '${escapePowerShellSingleQuote(fieldName)}' = @(${files.map((f) => `Get-Item -Path '${escapePowerShellSingleQuote(`./${f.name}`)}'`).join(', ')})`;
      return `# Membutuhkan PowerShell 7+ untuk parameter -Form (multipart/form-data)
$headers = @{
  'X-API-Key' = '${escapePowerShellSingleQuote(apiKey)}'
}

$form = @{
${fieldRows}
${fileEntry}
}

$response = Invoke-RestMethod \`
  -Uri '${escapePowerShellSingleQuote(endpointUrl(origin))}' \`
  -Method Post \`
  -Headers $headers \`
  -Form $form

$response | ConvertTo-Json -Depth 10`;
    },
  },
];

export const VALID_SNIPPET_LANG_IDS = new Set(SNIPPET_LANGUAGES.map((l) => l.id));

export function getSnippetLanguageMeta(langId) {
  return SNIPPET_LANGUAGES.find((item) => item.id === langId) || SNIPPET_LANGUAGES[0];
}

export function generateApiCodeSnippet({ lang = 'curl', origin = '', apiKey = 'API_KEY_SESI', spec = {} } = {}) {
  const meta = getSnippetLanguageMeta(lang);
  const safeKey = String(apiKey || 'API_KEY_SESI');
  const safeOrigin = normalizeBaseUrl(origin);
  const code = spec?.isMultipart
    ? meta.generateMultipart({ origin: safeOrigin, apiKey: safeKey, spec })
    : meta.generateJson({ origin: safeOrigin, apiKey: safeKey, bodyObj: spec?.bodyObj || {} });
  return { meta, code };
}
