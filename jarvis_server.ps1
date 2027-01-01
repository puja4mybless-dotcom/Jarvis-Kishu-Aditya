param(
    [switch]$NoBrowser,
    [int]$PreferredPort = 8765
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.Web

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$WebDir = Join-Path $ScriptDir "web"
$ConfigPath = Join-Path $ScriptDir "config.json"
$EnvPath = Join-Path $ScriptDir ".env"
$KnowledgePath = Join-Path $ScriptDir "knowledge.json"
$TtsScriptPath = Join-Path $ScriptDir "jarvis_tts_server.py"

function Get-DotEnvValue([string]$KeyName) {
    if (-not (Test-Path $EnvPath)) { return "" }
    try {
        foreach ($line in (Get-Content -Path $EnvPath -Encoding UTF8)) {
            $trim = $line.Trim()
            if (-not $trim -or $trim.StartsWith("#")) { continue }
            if ($trim -match "^$([regex]::Escape($KeyName))\s*=\s*(.*)$") {
                return $matches[1].Trim().Trim('"').Trim("'")
            }
        }
    } catch {}
    return ""
}

function Set-DotEnvValue([string]$KeyName, [string]$Value) {
    $lines = New-Object System.Collections.ArrayList
    $updated = $false
    if (Test-Path $EnvPath) {
        try {
            foreach ($line in (Get-Content -Path $EnvPath -Encoding UTF8)) {
                if ($line.Trim() -match "^$([regex]::Escape($KeyName))\s*=") {
                    if (-not $updated) {
                        [void]$lines.Add("$KeyName=$Value")
                        $updated = $true
                    }
                } else {
                    [void]$lines.Add($line)
                }
            }
        } catch {}
    }
    if (-not $updated) {
        [void]$lines.Add("$KeyName=$Value")
    }
    [System.IO.File]::WriteAllLines($EnvPath, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))
}

function Find-PythonExe {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\python.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\Python\Python313\python.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\Python\Python311\python.exe"),
        "C:\Python312\python.exe",
        "C:\Python311\python.exe"
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    $cmd = Get-Command python -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and ($cmd.Source -notmatch "WindowsApps")) {
        return $cmd.Source
    }
    return $null
}

# Generate per-session CSRF token
$rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
$tokenBytes = New-Object byte[] 24
$rng.GetBytes($tokenBytes)
$SessionToken = [Convert]::ToBase64String($tokenBytes).Replace("+", "-").Replace("/", "_").TrimEnd("=")

$ttsTokenBytes = New-Object byte[] 24
$rng.GetBytes($ttsTokenBytes)
$TtsToken = [Convert]::ToBase64String($ttsTokenBytes).Replace("+", "-").Replace("/", "_").TrimEnd("=")

# Load or initialize config
$DefaultConfig = @{
    assistantName = "J.A.R.V.I.S."
    userName = $env:USERNAME
    geminiApiKey = ""
    geminiModel = "gemini-flash-lite-latest"
    defaultLevel = "auto"
    googleEcosystemMode = "core"
}

function Load-Config {
    if (Test-Path $ConfigPath) {
        try {
            $raw = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $cfg = @{}
            foreach ($k in $DefaultConfig.Keys) {
                $prop = $raw.PSObject.Properties[$k]
                if ($null -ne $prop -and $null -ne $prop.Value) {
                    $cfg[$k] = $prop.Value
                } else {
                    $cfg[$k] = $DefaultConfig[$k]
                }
            }
            return $cfg
        } catch {
            return $DefaultConfig.Clone()
        }
    }
    return $DefaultConfig.Clone()
}

function Save-Config($cfg) {
    $cfg | ConvertTo-Json -Depth 4 | Set-Content -Path $ConfigPath -Encoding UTF8
}

$Config = Load-Config

# Load offline knowledge base
$KnowledgeEntries = @()
if (Test-Path $KnowledgePath) {
    try {
        $kb = Get-Content -Path $KnowledgePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($kb.entries) { $KnowledgeEntries = $kb.entries }
    } catch {}
}

# Google Ecosystem catalog (24 apps)
$GoogleApps = @(
    @{ id = "search"; name = "Google Search"; url = "https://www.google.com"; core = $true; icon = "search"; desc = "Web search" },
    @{ id = "gmail"; name = "Gmail"; url = "https://mail.google.com"; core = $true; icon = "mail"; desc = "Email" },
    @{ id = "youtube"; name = "YouTube"; url = "https://www.youtube.com"; core = $true; icon = "play"; desc = "Videos & channels" },
    @{ id = "drive"; name = "Google Drive"; url = "https://drive.google.com"; core = $true; icon = "drive"; desc = "Cloud storage" },
    @{ id = "docs"; name = "Google Docs"; url = "https://docs.google.com"; core = $true; icon = "doc"; desc = "Documents" },
    @{ id = "sheets"; name = "Google Sheets"; url = "https://sheets.google.com"; core = $true; icon = "sheet"; desc = "Spreadsheets" },
    @{ id = "slides"; name = "Google Slides"; url = "https://slides.google.com"; core = $false; icon = "slide"; desc = "Presentations" },
    @{ id = "forms"; name = "Google Forms"; url = "https://forms.google.com"; core = $false; icon = "form"; desc = "Surveys & forms" },
    @{ id = "calendar"; name = "Google Calendar"; url = "https://calendar.google.com"; core = $true; icon = "cal"; desc = "Schedule" },
    @{ id = "meet"; name = "Google Meet"; url = "https://meet.google.com"; core = $false; icon = "meet"; desc = "Video calls" },
    @{ id = "chat"; name = "Google Chat"; url = "https://chat.google.com"; core = $false; icon = "chat"; desc = "Messaging" },
    @{ id = "maps"; name = "Google Maps"; url = "https://maps.google.com"; core = $true; icon = "map"; desc = "Maps & navigation" },
    @{ id = "earth"; name = "Google Earth"; url = "https://earth.google.com"; core = $false; icon = "globe"; desc = "3D globe" },
    @{ id = "photos"; name = "Google Photos"; url = "https://photos.google.com"; core = $false; icon = "photo"; desc = "Photo library" },
    @{ id = "translate"; name = "Google Translate"; url = "https://translate.google.com"; core = $false; icon = "trans"; desc = "Translation" },
    @{ id = "keep"; name = "Google Keep"; url = "https://keep.google.com"; core = $false; icon = "note"; desc = "Notes & lists" },
    @{ id = "contacts"; name = "Google Contacts"; url = "https://contacts.google.com"; core = $false; icon = "user"; desc = "Contacts" },
    @{ id = "classroom"; name = "Google Classroom"; url = "https://classroom.google.com"; core = $false; icon = "edu"; desc = "Classes" },
    @{ id = "gemini"; name = "Google Gemini"; url = "https://gemini.google.com"; core = $false; icon = "ai"; desc = "AI assistant" },
    @{ id = "notebooklm"; name = "NotebookLM"; url = "https://notebooklm.google.com"; core = $false; icon = "book"; desc = "Research notes" },
    @{ id = "news"; name = "Google News"; url = "https://news.google.com"; core = $false; icon = "news"; desc = "Top headlines" },
    @{ id = "scholar"; name = "Google Scholar"; url = "https://scholar.google.com"; core = $false; icon = "scholar"; desc = "Research papers" },
    @{ id = "colab"; name = "Google Colab"; url = "https://colab.research.google.com"; core = $false; icon = "code"; desc = "Python notebooks" },
    @{ id = "play"; name = "Google Play"; url = "https://play.google.com"; core = $false; icon = "store"; desc = "Apps & games" }
)

$QuickFolders = @(
    @{ id = "desktop"; name = "Desktop"; path = [Environment]::GetFolderPath("Desktop") },
    @{ id = "documents"; name = "Documents"; path = [Environment]::GetFolderPath("MyDocuments") },
    @{ id = "downloads"; name = "Downloads"; path = (Join-Path $env:USERPROFILE "Downloads") },
    @{ id = "pictures"; name = "Pictures"; path = [Environment]::GetFolderPath("MyPictures") },
    @{ id = "music"; name = "Music"; path = [Environment]::GetFolderPath("MyMusic") },
    @{ id = "videos"; name = "Videos"; path = [Environment]::GetFolderPath("MyVideos") },
    @{ id = "jarvis"; name = "Jarvis Folder"; path = $ScriptDir },
    @{ id = "images"; name = "Generated Images"; path = (Join-Path $ScriptDir "generated_images") },
    @{ id = "home"; name = "User Home"; path = $env:USERPROFILE }
)

$ChromePath = $null
foreach ($candidate in @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)) {
    if (Test-Path $candidate) { $ChromePath = $candidate; break }
}

$EdgePath = $null
foreach ($candidate in @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
)) {
    if (Test-Path $candidate) { $EdgePath = $candidate; break }
}

function Open-UrlInBrowser([string]$Url) {
    if ([string]::IsNullOrWhiteSpace($Url)) { return }
    if (-not ($Url -match "^https?://" -or $Url -match "^tel:")) {
        throw "Unsupported URL scheme."
    }
    if ($Url -match "^tel:") {
        Start-Process $Url | Out-Null
        return
    }
    if ($ChromePath) {
        Start-Process -FilePath $ChromePath -ArgumentList @($Url) | Out-Null
    } else {
        Start-Process $Url | Out-Null
    }
}

function Open-GoogleBatch([array]$Urls) {
    if ($Urls.Count -eq 0) { return }
    if ($ChromePath) {
        # Launch Chrome with all requested URLs as tabs
        $quoted = $Urls | ForEach-Object { "`"$_`"" }
        Start-Process -FilePath $ChromePath -ArgumentList $quoted | Out-Null
    } else {
        foreach ($u in $Urls) {
            Start-Process $u | Out-Null
            Start-Sleep -Milliseconds 120
        }
    }
}

function Try-SafeMath([string]$Query) {
    $q = $Query.Trim().ToLowerInvariant()
    $q = $q -replace "^(what is|calculate|compute|solve|eval|evaluate)\s+", ""
    $q = $q -replace "\?$", ""
    $q = $q -replace "\bplus\b", "+"
    $q = $q -replace "\bminus\b", "-"
    $q = $q -replace "\btimes\b|\bmultiplied by\b|\bx\b", "*"
    $q = $q -replace "\bdivided by\b|\bover\b", "/"
    $q = $q -replace "\s+", ""
    if ($q -match "^[0-9\.\+\-\*/%\(\)]+$" -and $q -match "[\+\-\*/%]") {
        try {
            $dt = New-Object System.Data.DataTable
            $val = $dt.Compute($q, "")
            if ($null -ne $val -and "$val" -ne "") {
                return @{
                    matched = $true
                    answer = "The answer to $q is $val."
                    source = "Built-in Calculator"
                    level = "Math"
                    references = @()
                }
            }
        } catch {}
    }
    return @{ matched = $false }
}

function Search-OfflineKnowledge([string]$Query) {
    $q = $Query.ToLowerInvariant()
    $best = $null
    $bestScore = 0
    foreach ($entry in $KnowledgeEntries) {
        $score = 0
        foreach ($kw in $entry.keywords) {
            $k = $kw.ToLowerInvariant()
            if ($q.Contains($k)) {
                $score += ($k.Length + 5)
            }
        }
        if ($score -gt $bestScore) {
            $bestScore = $score
            $best = $entry
        }
    }
    if ($best -and $bestScore -ge 5) {
        return @{
            matched = $true
            answer = "$($best.title): $($best.answer)"
            source = "Jarvis Offline Knowledge Base ($($best.level))"
            level = $best.level
            references = @()
        }
    }
    return @{ matched = $false }
}

function Query-Wikipedia([string]$Query) {
    try {
        $clean = $Query.Trim()
        $clean = $clean -replace "^(who is|what is|what are|tell me about|explain|define|describe|where is|when was)\s+(a |an |the )?", ""
        $clean = $clean -replace "\?$", ""
        if ($clean.Length -lt 2) { return $null }
        $enc = [System.Web.HttpUtility]::UrlEncode($clean)
        $searchUrl = "https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=$enc&format=json&srlimit=3&utf8=1"
        $headers = @{ "User-Agent" = "JarvisLocalAssistant/1.0 (local desktop app)" }
        $sr = Invoke-RestMethod -Uri $searchUrl -Headers $headers -TimeoutSec 7
        if (-not $sr.query.search -or $sr.query.search.Count -eq 0) { return $null }
        $topTitle = $sr.query.search[0].title
        $titleSlug = [System.Web.HttpUtility]::UrlEncode($topTitle.Replace(" ", "_"))
        $summaryUrl = "https://en.wikipedia.org/api/rest_v1/page/summary/$titleSlug"
        $sum = Invoke-RestMethod -Uri $summaryUrl -Headers $headers -TimeoutSec 7
        if ($sum.extract) {
            $refs = @()
            if ($sum.content_urls -and $sum.content_urls.desktop -and $sum.content_urls.desktop.page) {
                $refs += @{ title = "Wikipedia: $topTitle"; url = $sum.content_urls.desktop.page }
            }
            return @{
                title = $topTitle
                extract = $sum.extract
                references = $refs
            }
        }
    } catch {}
    return $null
}

function Query-Arxiv([string]$Query) {
    try {
        $clean = $Query.Trim() -replace "^(what is|explain|tell me about|research on|papers on)\s+", ""
        $enc = [System.Web.HttpUtility]::UrlEncode($clean)
        $url = "https://export.arxiv.org/api/query?search_query=all:$enc&start=0&max_results=2"
        $resp = Invoke-WebRequest -Uri $url -TimeoutSec 7 -UseBasicParsing
        [xml]$xml = $resp.Content
        $ns = New-Object System.Xml.XmlNamespaceManager($xml.NameTable)
        $ns.AddNamespace("atom", "http://www.w3.org/2005/Atom")
        $entries = $xml.SelectNodes("//atom:entry", $ns)
        $items = @()
        foreach ($e in $entries) {
            $t = ($e.title -replace "\s+", " ").Trim()
            $id = ($e.id -replace "\s+", "").Trim()
            if ($t -and $id) {
                $items += @{ title = "arXiv: $t"; url = $id }
            }
        }
        return $items
    } catch {
        return @()
    }
}

function Get-EffectiveGeminiKey {
    $envFileKey = Get-DotEnvValue "GEMINI_API_KEY"
    if ($envFileKey) { return $envFileKey }
    if ($env:GEMINI_API_KEY -and $env:GEMINI_API_KEY.Trim()) { return $env:GEMINI_API_KEY.Trim() }
    if ($Config.geminiApiKey -and $Config.geminiApiKey.Trim()) { return $Config.geminiApiKey.Trim() }
    return ""
}

function Query-Gemini([string]$Query, [string]$Level, [array]$History) {
    $apiKey = Get-EffectiveGeminiKey
    if ([string]::IsNullOrWhiteSpace($apiKey)) { return $null }
    $primary = if ($Config.geminiModel) { $Config.geminiModel } else { "gemini-3.1-flash-lite-preview" }
    if ($primary -eq "gemini-2.0-flash" -or $primary -eq "gemini-2.5-flash") { $primary = "gemini-3.1-flash-lite-preview" }

    $levelInstruction = switch ($Level) {
        "nursery" { "Explain in a very warm, playful, simple way suitable for a Nursery or Kindergarten child (ages 3-6), using short sentences and friendly examples." }
        "school" { "Explain clearly for a school student (Classes 1-12) with structured steps, key definitions, and simple formulas or examples." }
        "ias" { "Answer at UPSC Civil Services / IAS rank standard: structured (Introduction, Constitutional/Policy/Historical context, Key Arguments/Facts, Way Forward), balanced, analytical, and accurate." }
        "space" { "Answer at an ISRO/NASA Space Scientist & Astrophysicist level: include rigorous physics, exact equations (plain ASCII/Unicode or clean notation), orders of magnitude, real mission examples, and caveats." }
        default { "Automatically adapt the explanation depth to match the user's question — from warm and simple for nursery questions, structured for school/IAS/UPSC questions, to rigorous scientific depth for space science and astrophysics questions. Keep the tone human, clear, and helpful like J.A.R.V.I.S." }
    }

    $isNcertOrChapter = ($Query -match "(?i)\b(ncert|hamare\s*atit|our\s*pasts|exploring\s*society|new\s*book|old\s*book|chapter|ch\s*\d+|पाठ|अध्याय|हमारे\s*अतीत|नई\s*किताब|पुरानी\s*किताब|marathas|colonial\s*era|reshaping\s*india|universal\s*franchise|factors\s*of\s*production|parliamentary\s*system|indian\s*architecture|cultural\s*currents)\b")

    $ncertContext = ""
    if ($isNcertOrChapter) {
        $ncertContext = @"

IMPORTANT NCERT EDITION KNOWLEDGE (MUST FOLLOW EXACTLY):
- Always distinguish carefully between the NEW NCERT (NCF-SE 2023 / NEP 2020, 2024–2026) and the OLD NCERT (pre-2024).
- If the user asks from the NEW book, answer STRICTLY from the NEW NCERT edition — NEVER substitute chapters from the old 'Hamare Atit 3' / 'Our Pasts - III'.
- If the user asks from the OLD book ('Hamare Atit 3' / 'Our Pasts - III'), answer from the OLD NCERT edition.
- If the user asks to compare or does not specify which edition, clearly label which is NEW NCERT and which is OLD NCERT.
- Verified Class 8 Social Science NEW NCERT ('Exploring Society: India and Beyond', 2025–26):
  * Part 1: Ch 1 Natural Resources and Their Use (Geo); Ch 2 Reshaping India's Political Map (Hist); Ch 3 The Rise of the Marathas (Hist); Ch 4 The Colonial Era in India (Hist); Ch 5 Universal Franchise and India's Electoral System (Civics); Ch 6 The Parliamentary System: Legislature and Executive (Civics); Ch 7 Factors of Production (Eco).
  * Part 2: Ch 1 World Geography: Some Glimpses (Geo); Ch 2 India's Long Road to Independence (Hist); Ch 3 A Journey Through Indian Architecture (Culture/Hist); Ch 4 The Role of the Judiciary in Our Society (Civics); Ch 5 Citizenship: Rights and Duties (Civics); Ch 6 Dynamics of Population (Geo/Eco); Ch 7 India's Urban Landscape (Geo/Soc); Ch 8 Cultural Currents: 13th to 17th Centuries (Hist/Culture).
- Verified Class 8 History OLD NCERT ('Our Pasts - III' / 'Hamare Atit - III'):
  * Ch 1 How, When and Where; Ch 2 From Trade to Territory; Ch 3 Ruling the Countryside; Ch 4 Tribals, Dikus and the Vision of a Golden Age; Ch 5 When People Rebel (1857 and After); Ch 6 Colonialism and the City; Ch 7 Weavers, Iron Smelters and Factory Owners; Ch 8 Civilising the "Native", Educating the Nation; Ch 9 Women, Caste and Reform; Ch 10 The Changing World of Visual Arts; Ch 11 The Making of the National Movement: 1870s–1947.
- When explaining any chapter, be COMPLETE and THOROUGH: cover (1) Chapter Title & Book/Edition, (2) Full Overview / Summary, (3) Every Key Topic & Subtopic explained in detail, (4) Important Dates, People, Terms & Definitions, (5) Causes, Impacts & Key Takeaways, and (6) Important Exam Q&A / Practice Points. Respond in the same language (English, Hindi, or Hinglish) the user asked in.
"@
    }

    $sysPrompt = "You are J.A.R.V.I.S., an advanced, polite, human-sounding desktop AI assistant. $levelInstruction$ncertContext Keep answers clear, well-structured, accurate, never invent facts, and stay strictly safe and lawful."

    # Drop earlier "search unavailable" notes so the model does not repeat them
    foreach ($h in @($History)) {
        if ($h -and $h.text) { $h.text = ([string]$h.text -replace '(?m)^[\[\(]Live search unavailable.*(\r?\n)*', '') }
    }

    # Only invoke live Search / News grounding for real-time queries (never for greetings or general chat!)
    $needsLiveSearch = ($Query -match "(?i)\b(news|headline|headlines|breaking|latest|today|today's|todays|yesterday|tomorrow|current|currently|now|live|score|scores|match|cricket|ipl|football|weather|forecast|temperature|rain|price|stock|market|nifty|sensex|crypto|bitcoin|rate|rupee|dollar|gold|election|result|results|trending|update|updates|2026|2027)\b")
    $searchErr = $null
    if ($needsLiveSearch) {
        try {
            if (-not $script:TtsProcess -or $script:TtsProcess.HasExited) { Start-TtsService }
            $ask = @{ query = $Query; system = $sysPrompt; history = @($History); apiKey = $apiKey } | ConvertTo-Json -Depth 6
            $r = Invoke-RestMethod -Uri "$TtsUrl/ask" -Method Post -Headers @{ "X-TTS-Token" = $TtsToken } `
                -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($ask)) -TimeoutSec 95
            if ($r.ok -and $r.text) {
                $label = if ($r.grounded) { "$($r.model) + Google Search" } else { $r.model }
                return @{ text = $r.text; model = $label; references = @($r.references) }
            }
        } catch {
            $searchErr = if ($_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
            $searchErr = $searchErr -replace '\s+', ' '
            if ($searchErr.Length -gt 450) { $searchErr = $searchErr.Substring(0, 450) }
            Write-Host "  [WARN] Search grounding failed: $searchErr" -ForegroundColor Yellow
        }
    }

    $contents = New-Object System.Collections.ArrayList
    if ($History) {
        $recent = @($History | Select-Object -Last 6)
        foreach ($h in $recent) {
            $role = if ($h.role -eq "model" -or $h.role -eq "assistant") { "model" } else { "user" }
            if ($h.text) {
                [void]$contents.Add(@{
                    role = $role
                    parts = @(@{ text = [string]$h.text })
                })
            }
        }
    }
    [void]$contents.Add(@{
        role = "user"
        parts = @(@{ text = $Query })
    })

    $payload = @{
        system_instruction = @{ parts = @(@{ text = $sysPrompt }) }
        contents = $contents
        generationConfig = @{
            temperature = 0.6
            maxOutputTokens = 4096
        }
    } | ConvertTo-Json -Depth 8

    $candidates = @($primary, "gemini-3.1-flash-lite-preview", "gemini-3-flash-preview", "gemini-2.5-flash-lite", "gemini-3.5-flash-lite", "gemini-flash-lite-latest") | Select-Object -Unique
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $lastErr = $null
    foreach ($m in $candidates) {
        try {
            $uri = "https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=$apiKey"
            $resp = Invoke-RestMethod -Uri $uri -Method Post -ContentType "application/json; charset=utf-8" -Body $bodyBytes -TimeoutSec 18
            if ($resp.candidates -and $resp.candidates[0].content.parts) {
                $text = ($resp.candidates[0].content.parts | ForEach-Object { $_.text }) -join ""
                if ($text.Trim()) {
                    if ($searchErr) { Write-Host "  [WARN] Live search fallback: $searchErr" -ForegroundColor DarkYellow }
                    return @{ text = $text.Trim(); model = $m; references = @() }
                }
            }
        } catch {
            $lastErr = $_.Exception.Message
        }
    }
    if ($lastErr) { throw $lastErr }
    return $null
}

function Resolve-TargetPath([string]$Target) {
    $t = $Target.Trim().Trim('"')
    $lower = $t.ToLowerInvariant()
    foreach ($f in $QuickFolders) {
        if ($lower -eq $f.id -or $lower -eq $f.name.ToLowerInvariant()) {
            return $f.path
        }
    }
    if ($lower -eq "this pc" -or $lower -eq "my computer" -or $lower -eq "computer") {
        return "shell:MyComputerFolder"
    }
    if ($lower -eq "recycle bin") {
        return "shell:RecycleBinFolder"
    }
    if ($lower -match "^[a-z]:$" ) {
        return "$t\"
    }
    return $t
}

function Search-UserFiles([string]$Query) {
    $q = $Query.Trim()
    if ([string]::IsNullOrWhiteSpace($q)) { return @() }
    $roots = @(
        [Environment]::GetFolderPath("Desktop"),
        [Environment]::GetFolderPath("MyDocuments"),
        (Join-Path $env:USERPROFILE "Downloads"),
        [Environment]::GetFolderPath("MyPictures"),
        [Environment]::GetFolderPath("MyVideos")
    ) | Where-Object { Test-Path $_ } | Select-Object -Unique

    $results = New-Object System.Collections.ArrayList
    foreach ($root in $roots) {
        try {
            $items = Get-ChildItem -Path $root -Recurse -Depth 2 -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -like "*$q*" } |
                Select-Object -First 8
            foreach ($item in $items) {
                [void]$results.Add(@{
                    name = $item.Name
                    path = $item.FullName
                    isDir = $item.PSIsContainer
                })
                if ($results.Count -ge 15) { return $results }
            }
        } catch {}
    }
    return $results
}

function Send-Json($Response, $Object, [int]$StatusCode = 200) {
    $json = $Object | ConvertTo-Json -Depth 8
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $Response.StatusCode = $StatusCode
    $Response.ContentType = "application/json; charset=utf-8"
    $Response.Headers.Add("Cache-Control", "no-store")
    $Response.ContentLength64 = $bytes.Length
    $Response.OutputStream.Write($bytes, 0, $bytes.Length)
    $Response.OutputStream.Close()
}

function Read-JsonBody($Request) {
    if (-not $Request.HasEntityBody) { return @{} }
    $reader = New-Object System.IO.StreamReader($Request.InputStream, [System.Text.Encoding]::UTF8)
    $raw = $reader.ReadToEnd()
    $reader.Close()
    if ([string]::IsNullOrWhiteSpace($raw)) { return @{} }
    return ($raw | ConvertFrom-Json)
}

function Get-MimeType([string]$Ext) {
    switch ($Ext.ToLowerInvariant()) {
        ".html" { return "text/html; charset=utf-8" }
        ".css"  { return "text/css; charset=utf-8" }
        ".js"   { return "application/javascript; charset=utf-8" }
        ".json" { return "application/json; charset=utf-8" }
        ".svg"  { return "image/svg+xml" }
        ".png"  { return "image/png" }
        ".jpg"  { return "image/jpeg" }
        ".jpeg" { return "image/jpeg" }
        ".webp" { return "image/webp" }
        ".ico"  { return "image/x-icon" }
        default { return "application/octet-stream" }
    }
}

function Invoke-JarvisRepair([bool]$ClearCooldowns = $true) {
    $report = New-Object System.Collections.ArrayList
    $fixedCount = 0

    # 1. Ensure required directories exist
    $imgDir = Join-Path $ScriptDir "generated_images"
    if (-not (Test-Path $imgDir)) {
        try {
            New-Item -ItemType Directory -Path $imgDir -Force | Out-Null
            [void]$report.Add("[FIXED] Recreated missing generated_images folder.")
            $fixedCount++
        } catch {
            [void]$report.Add("[WARN] Could not create generated_images: $($_.Exception.Message)")
        }
    } else {
        [void]$report.Add("[OK] generated_images folder present.")
    }

    # 2. Validate / repair config.json
    $cfgRepaired = $false
    if (Test-Path $ConfigPath) {
        try {
            $parsedCfg = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($parsedCfg.geminiModel -in @("gemini-2.0-flash", "gemini-2.5-flash")) {
                $script:Config.geminiModel = "gemini-3.5-flash-lite"
                Save-Config $script:Config
                [void]$report.Add("[FIXED] Upgraded retired chat model to gemini-3.5-flash-lite in config.json.")
                $fixedCount++; $cfgRepaired = $true
            }
        } catch {
            $script:Config = $DefaultConfig.Clone()
            Save-Config $script:Config
            [void]$report.Add("[FIXED] Repaired corrupted config.json with safe defaults.")
            $fixedCount++; $cfgRepaired = $true
        }
    } else {
        $script:Config = $DefaultConfig.Clone()
        Save-Config $script:Config
        [void]$report.Add("[FIXED] Created missing config.json with defaults.")
        $fixedCount++; $cfgRepaired = $true
    }
    if (-not $cfgRepaired) {
        [void]$report.Add("[OK] config.json valid (model=$($script:Config.geminiModel)).")
    }

    # 3. Validate knowledge.json
    if (Test-Path $KnowledgePath) {
        try {
            $kbObj = Get-Content -Path $KnowledgePath -Raw -Encoding UTF8 | ConvertFrom-Json
            $count = if ($kbObj.entries) { $kbObj.entries.Count } else { 0 }
            [void]$report.Add("[OK] knowledge.json valid ($count offline entries).")
        } catch {
            [void]$report.Add("[WARN] knowledge.json is invalid JSON — please check formatting.")
        }
    } else {
        [void]$report.Add("[WARN] knowledge.json not found.")
    }

    # 4. Verify .env and GEMINI_API_KEY
    $effectiveKey = Get-EffectiveGeminiKey
    if (-not [string]::IsNullOrWhiteSpace($effectiveKey)) {
        [void]$report.Add("[OK] GEMINI_API_KEY configured (length=$($effectiveKey.Length)).")
    } else {
        [void]$report.Add("[WARN] GEMINI_API_KEY missing in .env — add it for Gemini AI & Puck TTS.")
    }

    # 5. Clean corrupted or stale cooldown files
    foreach ($cdName in @(".tts_cooldowns.json", ".image_cooldowns.json")) {
        $cdPath = Join-Path $ScriptDir $cdName
        if (Test-Path $cdPath) {
            if ($ClearCooldowns) {
                try {
                    Remove-Item -Path $cdPath -Force -ErrorAction Stop
                    [void]$report.Add("[FIXED] Cleared $cdName so models are re-checked immediately.")
                    $fixedCount++
                } catch {}
            } else {
                try {
                    Get-Content -Path $cdPath -Raw -Encoding UTF8 | ConvertFrom-Json | Out-Null
                    [void]$report.Add("[OK] $cdName valid.")
                } catch {
                    Remove-Item -Path $cdPath -Force -ErrorAction SilentlyContinue
                    [void]$report.Add("[FIXED] Removed corrupted $cdName.")
                    $fixedCount++
                }
            }
        }
    }

    # 6. Check Python runtime & critical packages
    if ($PythonExe) {
        $pkgOut = ""
        try {
            $pkgOut = & $PythonExe -c "import google.genai, dotenv, requests; print('DEPS_OK')" 2>&1
        } catch {}
        if ($pkgOut -match "DEPS_OK") {
            [void]$report.Add("[OK] Python dependencies verified (google-genai, python-dotenv, requests).")
        } else {
            $reqPath = Join-Path $ScriptDir "requirements.txt"
            if (Test-Path $reqPath) {
                try {
                    & $PythonExe -m pip install -r $reqPath -q | Out-Null
                    [void]$report.Add("[FIXED] Reinstalled missing Python packages from requirements.txt.")
                    $fixedCount++
                } catch {
                    [void]$report.Add("[WARN] Could not auto-install Python packages: $($_.Exception.Message)")
                }
            } else {
                [void]$report.Add("[WARN] Missing Python packages and requirements.txt not found.")
            }
        }
    } else {
        [void]$report.Add("[WARN] Python 3.12 runtime not detected.")
    }

    # 7. Check & self-heal Python TTS/Image sidecar service
    $sidecarOk = $false
    if ($script:TtsProcess -and -not $script:TtsProcess.HasExited) {
        try {
            $h = Invoke-RestMethod -Uri "$TtsUrl/health" -TimeoutSec 2
            if ($h.ok) {
                $tokOk = $true
                try {
                    Invoke-RestMethod -Uri "$TtsUrl/generate-image" -Method Post `
                        -Headers @{ "X-TTS-Token" = $TtsToken } `
                        -ContentType "application/json" -Body '{}' -TimeoutSec 2 | Out-Null
                } catch {
                    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 403) {
                        $tokOk = $false
                    }
                }
                if ($tokOk) { $sidecarOk = $true }
            }
        } catch {}
    }

    if (-not $sidecarOk -or $ClearCooldowns) {
        Stop-TtsService
        Start-Sleep -Milliseconds 250
        Start-TtsService
        if ($script:TtsProcess -and -not $script:TtsProcess.HasExited) {
            [void]$report.Add("[FIXED] Restarted Jarvis TTS/Image sidecar cleanly with fresh session sync.")
            $fixedCount++
        } else {
            [void]$report.Add("[WARN] TTS/Image sidecar failed to restart.")
        }
    } else {
        [void]$report.Add("[OK] TTS/Image sidecar healthy & token synchronized.")
    }

    return @{
        ok = $true
        fixedCount = $fixedCount
        checks = @($report)
        message = if ($fixedCount -gt 0) {
            "Self-repair complete! Fixed $fixedCount issue(s)."
        } else {
            "Self-check complete! All Jarvis systems are healthy."
        }
        timestamp = (Get-Date).ToString("o")
    }
}

# Start HttpListener on loopback only
$Listener = $null
$Port = $PreferredPort
for ($p = $PreferredPort; $p -lt ($PreferredPort + 10); $p++) {
    try {
        $tryListener = New-Object System.Net.HttpListener
        $prefix = "http://127.0.0.1:$p/"
        $tryListener.Prefixes.Add($prefix)
        $tryListener.Start()
        $Listener = $tryListener
        $Port = $p
        break
    } catch {
        if ($tryListener) { try { $tryListener.Close() } catch {} }
    }
}

if (-not $Listener) {
    Write-Error "Could not bind to localhost port range $PreferredPort..$($PreferredPort+9)."
    exit 1
}

$AppUrl = "http://127.0.0.1:$Port/"
$TtsPort = $Port + 1
$TtsUrl = "http://127.0.0.1:$TtsPort"
$PythonExe = Find-PythonExe
$TtsProcess = $null

function Start-TtsService {
    if (-not $PythonExe -or -not (Test-Path $TtsScriptPath)) {
        Write-Host "  [WARN] TTS Python service not started (Python or script missing)." -ForegroundColor Yellow
        return
    }
    # Stop voice servers left over from earlier Jarvis windows (they reject the new session token)
    try {
        Get-CimInstance Win32_Process -Filter "Name LIKE 'python%'" |
            Where-Object { $_.CommandLine -like "*jarvis_tts_server.py*--port*" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 300
    } catch {}
    try {
        $script:TtsProcess = Start-Process -FilePath $PythonExe `
            -ArgumentList @("`"$TtsScriptPath`"", "--port", "$TtsPort", "--token", "$TtsToken", "--parent", "$PID") `
            -WorkingDirectory $ScriptDir -WindowStyle Hidden -PassThru
        # Wait until /health responds (up to 10s) so the very first voice request never hits a race error
        $ready = $false
        for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Milliseconds 250
            if ($script:TtsProcess.HasExited) { break }
            try {
                $h = Invoke-RestMethod -Uri "$TtsUrl/health" -TimeoutSec 1
                if ($h.ok) { $ready = $true; break }
            } catch {}
        }
        if ($ready) {
            Write-Host "  TTS Streamer Ready: $TtsUrl (Gemini TTS Puck Only)" -ForegroundColor Green
        } else {
            Write-Host "  [WARN] TTS Streamer did not report ready within 10s." -ForegroundColor Yellow
        }
    } catch {
        Write-Host "  [WARN] Failed to launch TTS service: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

function Stop-TtsService {
    if ($script:TtsProcess -and -not $script:TtsProcess.HasExited) {
        try {
            Invoke-RestMethod -Uri "$TtsUrl/shutdown" -Method Post -Headers @{ "X-TTS-Token" = $TtsToken } -TimeoutSec 2 | Out-Null
        } catch {}
        Start-Sleep -Milliseconds 200
        if (-not $script:TtsProcess.HasExited) {
            try { Stop-Process -Id $script:TtsProcess.Id -Force } catch {}
        }
    }
}

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  J.A.R.V.I.S. AI Assistant Server Online" -ForegroundColor Cyan
Write-Host "  URL: $AppUrl" -ForegroundColor Green
Start-TtsService
Write-Host "  Press Ctrl+C in this window or use Shutdown in UI." -ForegroundColor Gray
Write-Host "=====================================================" -ForegroundColor Cyan

# Launch HUD in Chrome/Edge app mode
if (-not $NoBrowser) {
    if ($ChromePath) {
        Start-Process -FilePath $ChromePath -ArgumentList @("--app=$AppUrl", "--window-size=1280,820") | Out-Null
    } elseif ($EdgePath) {
        Start-Process -FilePath $EdgePath -ArgumentList @("--app=$AppUrl", "--window-size=1280,820") | Out-Null
    } else {
        Start-Process $AppUrl | Out-Null
    }
}

$Running = $true
while ($Running -and $Listener.IsListening) {
    try {
        $Context = $Listener.GetContext()
        $Request = $Context.Request
        $Response = $Context.Response
        $Path = $Request.Url.AbsolutePath
        $Method = $Request.HttpMethod

        # Validate Host header is loopback
        $reqHost = $Request.Headers["Host"]
        if ($reqHost -and -not ($reqHost -match "^(127\.0\.0\.1|localhost)(:\d+)?$")) {
            Send-Json $Response @{ ok = $false; error = "Forbidden host" } 403
            continue
        }

        # Ignore favicon requests cleanly (prevents browser 404 console noise)
        if ($Method -eq "GET" -and $Path -eq "/favicon.ico") {
            $Response.StatusCode = 204
            $Response.OutputStream.Close()
            continue
        }

        # Serve locally generated images (strictly filename-sanitized, no path traversal)
        if ($Method -eq "GET" -and $Path.StartsWith("/generated_images/")) {
            $fname = $Path.Substring("/generated_images/".Length)
            if (-not ($fname -match "^[a-zA-Z0-9_\-\.]+\.(png|jpg|jpeg|webp)$")) {
                Send-Json $Response @{ ok = $false; error = "Invalid image filename" } 400
                continue
            }
            $imgDir = Join-Path $ScriptDir "generated_images"
            $imgPath = Join-Path $imgDir $fname
            if (-not (Test-Path $imgPath -PathType Leaf)) {
                $Response.StatusCode = 404
                $Response.OutputStream.Close()
                continue
            }
            $ext = [System.IO.Path]::GetExtension($imgPath)
            $bytes = [System.IO.File]::ReadAllBytes($imgPath)
            $Response.ContentType = Get-MimeType $ext
            $Response.Headers.Add("Cache-Control", "public, max-age=86400")
            $Response.ContentLength64 = $bytes.Length
            $Response.OutputStream.Write($bytes, 0, $bytes.Length)
            $Response.OutputStream.Close()
            continue
        }

        # Static files
        if ($Method -eq "GET" -and -not $Path.StartsWith("/api/")) {
            $rel = if ($Path -eq "/" -or $Path -eq "") { "index.html" } else { $Path.TrimStart("/") }
            if ($rel -match "\.\.") {
                Send-Json $Response @{ ok = $false; error = "Invalid path" } 400
                continue
            }
            $filePath = Join-Path $WebDir $rel
            if (-not (Test-Path $filePath -PathType Leaf)) {
                $Response.StatusCode = 404
                $Response.OutputStream.Close()
                continue
            }
            $ext = [System.IO.Path]::GetExtension($filePath)
            if ($rel -eq "index.html") {
                $html = Get-Content -Path $filePath -Raw -Encoding UTF8
                $html = $html.Replace("{{JARVIS_SESSION_TOKEN}}", $SessionToken)
                $bytes = [System.Text.Encoding]::UTF8.GetBytes($html)
            } else {
                $bytes = [System.IO.File]::ReadAllBytes($filePath)
            }
            $Response.ContentType = Get-MimeType $ext
            $Response.Headers.Add("Cache-Control", "no-store")
            $Response.ContentLength64 = $bytes.Length
            $Response.OutputStream.Write($bytes, 0, $bytes.Length)
            $Response.OutputStream.Close()
            continue
        }

        # API: Status
        if ($Method -eq "GET" -and $Path -eq "/api/status") {
            $osName = "Windows"
            try { $osName = (Get-CimInstance Win32_OperatingSystem).Caption } catch {}
            $drives = @()
            try {
                $drives = Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Root } | ForEach-Object {
                    @{
                        name = $_.Name
                        root = $_.Root
                        freeGB = if ($_.Free) { [math]::Round($_.Free / 1GB, 1) } else { 0 }
                    }
                }
            } catch {}
            $effectiveKey = Get-EffectiveGeminiKey
            Send-Json $Response @{
                ok = $true
                assistantName = $Config.assistantName
                userName = $Config.userName
                os = $osName
                computerName = $env:COMPUTERNAME
                hasGeminiKey = (-not [string]::IsNullOrWhiteSpace($effectiveKey))
                envFilePresent = (Test-Path $EnvPath)
                ttsModel = "gemini-3.8-flash-tts"
                ttsVoice = "Puck"
                ttsServiceReady = ($null -ne $TtsProcess -and -not $TtsProcess.HasExited)
                geminiModel = $Config.geminiModel
                defaultLevel = $Config.defaultLevel
                googleEcosystemMode = $Config.googleEcosystemMode
                chromeAvailable = ($null -ne $ChromePath)
                googleApps = $GoogleApps
                quickFolders = $QuickFolders
                drives = $drives
                serverTime = (Get-Date).ToString("o")
            }
            continue
        }

        # API: TTS Health
        if ($Method -eq "GET" -and $Path -eq "/api/tts/health") {
            try {
                $h = Invoke-RestMethod -Uri "$TtsUrl/health" -TimeoutSec 3
                Send-Json $Response $h 200
            } catch {
                Send-Json $Response @{
                    ok = $false
                    engine = "gemini-tts"
                    model = "gemini-3.8-flash-tts"
                    voice = "Puck"
                    error = "TTS service unavailable: $($_.Exception.Message)"
                } 503
            }
            continue
        }

        # API: Config GET
        if ($Method -eq "GET" -and $Path -eq "/api/config") {
            $effectiveKey = Get-EffectiveGeminiKey
            $envKeyPresent = (-not [string]::IsNullOrWhiteSpace((Get-DotEnvValue "GEMINI_API_KEY")))
            $masked = ""
            if (-not [string]::IsNullOrWhiteSpace($effectiveKey)) {
                $len = $effectiveKey.Length
                $masked = if ($len -gt 8) { ("*" * 8) + $effectiveKey.Substring($len - 4) } else { "********" }
            }
            Send-Json $Response @{
                ok = $true
                assistantName = $Config.assistantName
                userName = $Config.userName
                hasGeminiKey = (-not [string]::IsNullOrWhiteSpace($effectiveKey))
                envKeyPresent = $envKeyPresent
                envFilePresent = (Test-Path $EnvPath)
                geminiKeyMasked = $masked
                geminiModel = $Config.geminiModel
                ttsModel = "gemini-3.8-flash-tts"
                ttsVoice = "Puck"
                defaultLevel = $Config.defaultLevel
                googleEcosystemMode = $Config.googleEcosystemMode
            }
            continue
        }

        # Require CSRF token on all POST endpoints
        if ($Method -eq "POST") {
            $hdrToken = $Request.Headers["X-Jarvis-Token"]
            if ($hdrToken -ne $SessionToken) {
                Send-Json $Response @{ ok = $false; error = "Invalid session token. Please refresh Jarvis." } 403
                continue
            }
        }

        # API: Config POST
        if ($Method -eq "POST" -and $Path -eq "/api/config") {
            $body = Read-JsonBody $Request
            if ($null -ne $body.assistantName -and "$($body.assistantName)".Trim()) { $Config.assistantName = "$($body.assistantName)".Trim() }
            if ($null -ne $body.userName -and "$($body.userName)".Trim()) { $Config.userName = "$($body.userName)".Trim() }
            if ($null -ne $body.geminiModel -and "$($body.geminiModel)".Trim()) { $Config.geminiModel = "$($body.geminiModel)".Trim() }
            if ($null -ne $body.defaultLevel -and "$($body.defaultLevel)".Trim()) { $Config.defaultLevel = "$($body.defaultLevel)".Trim() }
            if ($null -ne $body.googleEcosystemMode -and "$($body.googleEcosystemMode)".Trim()) { $Config.googleEcosystemMode = "$($body.googleEcosystemMode)".Trim() }
            if ($body.clearGeminiKey -eq $true) {
                $Config.geminiApiKey = ""
                $env:GEMINI_API_KEY = ""
                Set-DotEnvValue "GEMINI_API_KEY" ""
            } elseif ($null -ne $body.geminiApiKey -and "$($body.geminiApiKey)".Trim()) {
                $newKey = "$($body.geminiApiKey)".Trim()
                $Config.geminiApiKey = $newKey
                $env:GEMINI_API_KEY = $newKey
                Set-DotEnvValue "GEMINI_API_KEY" $newKey
            }
            Save-Config $Config
            $hasKeyNow = (-not [string]::IsNullOrWhiteSpace((Get-EffectiveGeminiKey)))
            Send-Json $Response @{
                ok = $true
                message = "Settings saved."
                hasGeminiKey = $hasKeyNow
            }
            continue
        }

        # API: Self-Repair / Auto-Heal
        if ($Method -eq "POST" -and $Path -eq "/api/repair") {
            $body = Read-JsonBody $Request
            $clearCd = if ($null -ne $body.clearCooldowns) { [bool]$body.clearCooldowns } else { $true }
            $repairRes = Invoke-JarvisRepair -ClearCooldowns $clearCd
            Send-Json $Response $repairRes 200
            continue
        }

        # API: Shutdown
        if ($Method -eq "POST" -and $Path -eq "/api/shutdown") {
            Send-Json $Response @{ ok = $true; message = "Shutting down Jarvis server. Goodbye!" }
            $Running = $false
            continue
        }

        # API: Image Generation Proxy (auto-restarts sidecar on 403/connection drop)
        if ($Method -eq "POST" -and $Path -eq "/api/image/generate") {
            $body = Read-JsonBody $Request
            $prompt = "$($body.prompt)".Trim()
            if ([string]::IsNullOrWhiteSpace($prompt)) {
                Send-Json $Response @{ ok = $false; error = "Please describe the image you want me to generate." } 400
                continue
            }
            if (-not $TtsProcess -or $TtsProcess.HasExited) {
                Start-TtsService
            }
            $payloadObj = @{ prompt = $prompt }
            $effectiveKey = Get-EffectiveGeminiKey
            if ($effectiveKey) { $payloadObj.apiKey = $effectiveKey }
            if ($body.model) { $payloadObj.model = "$($body.model)".Trim() }
            $payloadBytes = [System.Text.Encoding]::UTF8.GetBytes(($payloadObj | ConvertTo-Json -Compress))

            $sent = $false
            for ($attempt = 0; $attempt -lt 2; $attempt++) {
                try {
                    $resp = Invoke-RestMethod -Uri "$TtsUrl/generate-image" -Method Post `
                        -Headers @{ "X-TTS-Token" = $TtsToken } `
                        -ContentType "application/json; charset=utf-8" `
                        -Body $payloadBytes -TimeoutSec 75
                    Send-Json $Response $resp 200
                    $sent = $true
                    break
                } catch [System.Net.WebException] {
                    $we = $_.Exception
                    $errCode = 502
                    $errBody = $null
                    if ($we.Response) {
                        try {
                            $errCode = [int]$we.Response.StatusCode
                            $errReader = New-Object System.IO.StreamReader($we.Response.GetResponseStream(), [System.Text.Encoding]::UTF8)
                            $errBody = $errReader.ReadToEnd()
                            $errReader.Close()
                            $we.Response.Close()
                        } catch {}
                    }
                    # If stale sidecar returned 403 or connection dropped, restart sidecar cleanly and retry once
                    if ($attempt -eq 0 -and ($errCode -eq 403 -or -not $we.Response)) {
                        Start-TtsService
                        continue
                    }
                    if ($errBody) {
                        $bytes = [System.Text.Encoding]::UTF8.GetBytes($errBody)
                        $Response.StatusCode = $errCode
                        $Response.ContentType = "application/json; charset=utf-8"
                        $Response.ContentLength64 = $bytes.Length
                        $Response.OutputStream.Write($bytes, 0, $bytes.Length)
                        $Response.OutputStream.Close()
                    } else {
                        Send-Json $Response @{ ok = $false; error = "Image generation failed: $($we.Message)" } $errCode
                    }
                    $sent = $true
                    break
                } catch {
                    Send-Json $Response @{ ok = $false; error = "Image generation failed: $($_.Exception.Message)" } 500
                    $sent = $true
                    break
                }
            }
            if (-not $sent) {
                Send-Json $Response @{ ok = $false; error = "Image generation service did not respond after restart." } 502
            }
            continue
        }

        # API: Gemini TTS Streaming Proxy (low-latency chunked raw PCM)
        if ($Method -eq "POST" -and $Path -eq "/api/tts/stream") {
            $body = Read-JsonBody $Request
            $text = "$($body.text)".Trim()
            if ([string]::IsNullOrWhiteSpace($text)) {
                Send-Json $Response @{ ok = $false; error = "No text provided." } 400
                continue
            }
            if (-not $TtsProcess -or $TtsProcess.HasExited) {
                Start-TtsService
            }
            $upstreamPayload = @{ text = $text }
            $effectiveKey = Get-EffectiveGeminiKey
            if ($effectiveKey) { $upstreamPayload.apiKey = $effectiveKey }
            $payloadBytes = [System.Text.Encoding]::UTF8.GetBytes(($upstreamPayload | ConvertTo-Json -Compress))

            $upstreamReq = [System.Net.HttpWebRequest]::Create("$TtsUrl/stream")
            $upstreamReq.Method = "POST"
            $upstreamReq.ContentType = "application/json; charset=utf-8"
            $upstreamReq.Headers.Add("X-TTS-Token", $TtsToken)
            $upstreamReq.Timeout = 60000
            $upstreamReq.ReadWriteTimeout = 60000
            $upstreamReq.ContentLength = $payloadBytes.Length

            try {
                $reqStream = $upstreamReq.GetRequestStream()
                $reqStream.Write($payloadBytes, 0, $payloadBytes.Length)
                $reqStream.Close()

                $upstreamResp = $upstreamReq.GetResponse()
                $srHdr = $upstreamResp.Headers["X-Audio-Sample-Rate"]
                if (-not $srHdr) { $srHdr = "24000" }
                $modelHdr = $upstreamResp.Headers["X-TTS-Model"]
                if (-not $modelHdr) { $modelHdr = "gemini-3.8-flash-lite-tts" }
                $fmtHdr = $upstreamResp.Headers["X-TTS-Format"]
                if (-not $fmtHdr) { $fmtHdr = "pcm" }
                $voiceHdr = $upstreamResp.Headers["X-TTS-Voice"]
                if (-not $voiceHdr) { $voiceHdr = "Puck" }
                $Response.StatusCode = 200
                $Response.SendChunked = $true
                $Response.ContentType = $upstreamResp.ContentType
                $Response.Headers.Add("X-Audio-Sample-Rate", $srHdr)
                $Response.Headers.Add("X-TTS-Format", $fmtHdr)
                $Response.Headers.Add("X-TTS-Model", $modelHdr)
                $Response.Headers.Add("X-TTS-Voice", $voiceHdr)
                $Response.Headers.Add("Cache-Control", "no-store")

                $inStream = $upstreamResp.GetResponseStream()
                $buf = New-Object byte[] 4096
                while (($read = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {
                    $Response.OutputStream.Write($buf, 0, $read)
                    $Response.OutputStream.Flush()
                }
                $inStream.Close()
                $upstreamResp.Close()
                $Response.OutputStream.Close()
            } catch [System.Net.WebException] {
                $we = $_.Exception
                $errCode = 502
                $errBody = $null
                if ($we.Response) {
                    try {
                        $errCode = [int]$we.Response.StatusCode
                        $errReader = New-Object System.IO.StreamReader($we.Response.GetResponseStream(), [System.Text.Encoding]::UTF8)
                        $errBody = $errReader.ReadToEnd()
                        $errReader.Close()
                        $we.Response.Close()
                    } catch {}
                }
                if ($errBody) {
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($errBody)
                    $Response.StatusCode = $errCode
                    $Response.ContentType = "application/json; charset=utf-8"
                    $Response.ContentLength64 = $bytes.Length
                    $Response.OutputStream.Write($bytes, 0, $bytes.Length)
                    $Response.OutputStream.Close()
                } else {
                    Send-Json $Response @{ ok = $false; error = "Gemini TTS stream error: $($we.Message)" } $errCode
                }
            } catch {
                try { $Response.OutputStream.Close() } catch {}
            }
            continue
        }

        # API: Camera vision and gesture control (handled by the Python service)
        if ($Method -eq "POST" -and ($Path -eq "/api/vision" -or $Path -eq "/api/gesture")) {
            try {
                if (-not $TtsProcess -or $TtsProcess.HasExited) { Start-TtsService }
                $json = (Read-JsonBody $Request) | ConvertTo-Json -Compress
                $resp = Invoke-RestMethod -Uri "$TtsUrl$($Path.Substring(4))" -Method Post -Headers @{ "X-TTS-Token" = $TtsToken } `
                    -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 70
                Send-Json $Response $resp 200
            } catch {
                $why = if ($_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
                Send-Json $Response @{ ok = $false; error = "Camera service: $why" } 200
            }
            continue
        }

        # API: Ask AI (Nursery -> School -> IAS/UPSC -> Space Scientist)
        if ($Method -eq "POST" -and $Path -eq "/api/ask") {
            $body = Read-JsonBody $Request
            $query = "$($body.query)".Trim()
            $level = if ($body.level) { "$($body.level)".ToLowerInvariant() } else { "auto" }
            $history = if ($body.history) { @($body.history) } else { @() }

            if ([string]::IsNullOrWhiteSpace($query)) {
                Send-Json $Response @{ ok = $false; error = "Query is empty." } 400
                continue
            }

            # 1) Built-in safe math calculator runs offline FIRST (zero API quota used)
            $mathRes = Try-SafeMath $query
            if ($mathRes.matched) {
                Send-Json $Response @{
                    ok = $true
                    answer = $mathRes.answer
                    source = $mathRes.source
                    level = $mathRes.level
                    usedGemini = $false
                    references = @()
                }
                continue
            }

            # 2) Try Gemini API if configured (via .env GEMINI_API_KEY, env var, or config.json)
            $geminiError = $null
            if (-not [string]::IsNullOrWhiteSpace((Get-EffectiveGeminiKey))) {
                try {
                    $gRes = Query-Gemini -Query $query -Level $level -History $history
                    if ($gRes -and $gRes.text) {
                        Send-Json $Response @{
                            ok = $true
                            answer = $gRes.text
                            source = "Gemini AI ($($gRes.model))"
                            level = $level
                            usedGemini = $true
                            references = @($gRes.references)
                        }
                        continue
                    }
                } catch {
                    $geminiError = $_.Exception.Message
                }
            }

            # 3) Built-in curated Nursery -> IAS -> Space Scientist knowledge base
            $kbRes = Search-OfflineKnowledge $query
            if ($kbRes.matched) {
                $refs = @()
                if ($level -eq "space" -or $query -match "(?i)space|orbit|black hole|rocket|nasa|isro|quantum|relativity|galaxy|star|exoplanet") {
                    $refs = Query-Arxiv $query
                }
                Send-Json $Response @{
                    ok = $true
                    answer = $kbRes.answer
                    source = $kbRes.source
                    level = $kbRes.level
                    usedGemini = $false
                    references = $refs
                }
                continue
            }

            # 4) Live Wikipedia + optional arXiv lookup (zero API key required!)
            $wiki = Query-Wikipedia $query
            $arxivRefs = @()
            if ($level -eq "space" -or $query -match "(?i)space|orbit|black hole|rocket|nasa|isro|astrophysics|quantum|relativity|cosmology|planet|satellite|propulsion") {
                $arxivRefs = Query-Arxiv $query
            }
            if ($wiki) {
                $allRefs = @($wiki.references) + @($arxivRefs)
                $note = if ($geminiError) { "`n`n(Note: Gemini API fallback used because: $geminiError)" } else { "" }
                Send-Json $Response @{
                    ok = $true
                    answer = "$($wiki.extract)$note"
                    source = "Wikipedia Live Knowledge ($($wiki.title))"
                    level = $level
                    usedGemini = $false
                    references = $allRefs
                }
                continue
            }

            # 5) Friendly fallback (clean 429 quota notice if Gemini quota was reached)
            if ($geminiError -and ($geminiError -match "429|RESOURCE_EXHAUSTED|free quota limit")) {
                $fallbackMsg = "Sir, Gemini API free quota limit has been reached temporarily. Please wait 1 minute and try again."
                $fbSource = "Gemini Quota Notice"
            } else {
                $fallbackMsg = "I could not find an exact entry for `"$query`" in my offline Nursery-to-Space-Science knowledge base or Wikipedia right now."
                $fbSource = "Jarvis Local Engine"
                if (-not [string]::IsNullOrWhiteSpace($Config.geminiApiKey) -and $geminiError) {
                    $fallbackMsg += " Also, the Gemini API returned an error: $geminiError"
                } else {
                    $fallbackMsg += " Tip: Open Settings (gear icon) and add your Gemini API key for full conversational answers across Nursery, School, IAS/UPSC, and Space Scientist topics."
                }
            }
            Send-Json $Response @{
                ok = $true
                answer = $fallbackMsg
                source = $fbSource
                level = $level
                usedGemini = $false
                references = $arxivRefs
            }
            continue
        }

        # API: Desktop Actions (strictly allowlisted)
        if ($Method -eq "POST" -and $Path -eq "/api/action") {
            $body = Read-JsonBody $Request
            $action = "$($body.action)".ToLowerInvariant()

            switch ($action) {
                "lock_pc" {
                    Start-Process -FilePath "rundll32.exe" -ArgumentList "user32.dll,LockWorkStation" | Out-Null
                    Send-Json $Response @{ ok = $true; message = "Locking your computer now, sir." }
                }

                "open_google_app" {
                    $appId = "$($body.appId)".ToLowerInvariant()
                    $app = $GoogleApps | Where-Object { $_.id -eq $appId -or $_.name.ToLowerInvariant() -eq $appId } | Select-Object -First 1
                    if (-not $app) {
                        Send-Json $Response @{ ok = $false; error = "Unknown Google app: $appId" } 400
                        break
                    }
                    Open-UrlInBrowser $app.url
                    Send-Json $Response @{ ok = $true; message = "Opening $($app.name)." }
                }

                "open_google_all" {
                    $mode = if ($body.mode) { "$($body.mode)".ToLowerInvariant() } else { $Config.googleEcosystemMode }
                    if ($mode -eq "all" -or $mode -eq "full") {
                        $urls = @($GoogleApps | ForEach-Object { $_.url })
                        Open-GoogleBatch $urls
                        Send-Json $Response @{ ok = $true; message = "Opening the full Google ecosystem ($($urls.Count) apps) in your browser." }
                    } else {
                        $core = @($GoogleApps | Where-Object { $_.core -eq $true })
                        $urls = @($core | ForEach-Object { $_.url })
                        Open-GoogleBatch $urls
                        Send-Json $Response @{ ok = $true; message = "Opening core Google ecosystem ($($urls.Count) apps): $(($core | ForEach-Object { $_.name }) -join ', ')." }
                    }
                }

                "open_youtube_channel" {
                    $channel = "$($body.query)".Trim()
                    if ([string]::IsNullOrWhiteSpace($channel)) {
                        Open-UrlInBrowser "https://www.youtube.com"
                        Send-Json $Response @{ ok = $true; message = "Opening YouTube." }
                        break
                    }
                    if ($channel.StartsWith("@")) {
                        $handle = $channel -replace "[^a-zA-Z0-9_\.\-@]", ""
                        Open-UrlInBrowser "https://www.youtube.com/$handle"
                        Send-Json $Response @{ ok = $true; message = "Opening YouTube channel $handle." }
                    } else {
                        $enc = [System.Web.HttpUtility]::UrlEncode($channel)
                        # sp=EgIQAg%3D%3D filters YouTube search results specifically to Channels
                        Open-UrlInBrowser "https://www.youtube.com/results?search_query=$enc&sp=EgIQAg%3D%3D"
                        Send-Json $Response @{ ok = $true; message = "Searching YouTube for channel `"$channel`"." }
                    }
                }

                "open_youtube_search" {
                    $q = "$($body.query)".Trim()
                    if ([string]::IsNullOrWhiteSpace($q)) {
                        Open-UrlInBrowser "https://www.youtube.com"
                        Send-Json $Response @{ ok = $true; message = "Opening YouTube." }
                        break
                    }
                    $enc = [System.Web.HttpUtility]::UrlEncode($q)
                    Open-UrlInBrowser "https://www.youtube.com/results?search_query=$enc"
                    Send-Json $Response @{ ok = $true; message = "Searching YouTube for `"$q`"." }
                }

                "open_url" {
                    $url = "$($body.url)".Trim()
                    if (-not ($url -match "^https?://")) {
                        Send-Json $Response @{ ok = $false; error = "Only http/https URLs are allowed." } 400
                        break
                    }
                    Open-UrlInBrowser $url
                    Send-Json $Response @{ ok = $true; message = "Opening $url." }
                }

                "open_path" {
                    $rawTarget = "$($body.path)"
                    if ([string]::IsNullOrWhiteSpace($rawTarget)) {
                        Send-Json $Response @{ ok = $false; error = "No path specified." } 400
                        break
                    }
                    $resolved = Resolve-TargetPath $rawTarget
                    if ($resolved.StartsWith("shell:")) {
                        Start-Process -FilePath "explorer.exe" -ArgumentList $resolved | Out-Null
                        Send-Json $Response @{ ok = $true; message = "Opening $rawTarget." }
                    } elseif (Test-Path $resolved) {
                        Start-Process -FilePath "explorer.exe" -ArgumentList "`"$resolved`"" | Out-Null
                        Send-Json $Response @{ ok = $true; message = "Opening $resolved." }
                    } else {
                        # Try fuzzy search in user folders
                        $matches = @(Search-UserFiles $rawTarget)
                        if ($matches.Count -eq 1) {
                            Start-Process -FilePath "explorer.exe" -ArgumentList "`"$($matches[0].path)`"" | Out-Null
                            Send-Json $Response @{ ok = $true; message = "Found and opened $($matches[0].name)." }
                        } elseif ($matches.Count -gt 1) {
                            Send-Json $Response @{ ok = $true; message = "I found $($matches.Count) matching items for `"$rawTarget`". Click one below to open it."; results = $matches }
                        } else {
                            Send-Json $Response @{ ok = $false; error = "Could not find file or folder: $rawTarget" } 404
                        }
                    }
                }

                "search_files" {
                    $q = "$($body.query)".Trim()
                    $matches = @(Search-UserFiles $q)
                    if ($matches.Count -eq 0) {
                        Send-Json $Response @{ ok = $true; message = "No files or folders matched `"$q`" in your Desktop, Documents, Downloads, Pictures, or Videos."; results = @() }
                    } else {
                        Send-Json $Response @{ ok = $true; message = "Found $($matches.Count) item(s) matching `"$q`"."; results = $matches }
                    }
                }

                "open_windows_app" {
                    $app = "$($body.app)".ToLowerInvariant().Trim()
                    switch ($app) {
                        "chrome"       { if ($ChromePath) { Start-Process $ChromePath | Out-Null } else { throw "Google Chrome not found." }; $msg = "Opening Google Chrome." }
                        "edge"         { if ($EdgePath) { Start-Process $EdgePath | Out-Null } else { Start-Process "msedge.exe" | Out-Null }; $msg = "Opening Microsoft Edge." }
                        "notepad"      { Start-Process "notepad.exe" | Out-Null; $msg = "Opening Notepad." }
                        "calc"         { Start-Process "calc.exe" | Out-Null; $msg = "Opening Calculator." }
                        "calculator"   { Start-Process "calc.exe" | Out-Null; $msg = "Opening Calculator." }
                        "paint"        { Start-Process "mspaint.exe" | Out-Null; $msg = "Opening Paint." }
                        "mspaint"      { Start-Process "mspaint.exe" | Out-Null; $msg = "Opening Paint." }
                        "explorer"     { Start-Process "explorer.exe" | Out-Null; $msg = "Opening File Explorer." }
                        "files"        { Start-Process "explorer.exe" | Out-Null; $msg = "Opening File Explorer." }
                        "settings"     { Start-Process "ms-settings:" | Out-Null; $msg = "Opening Windows Settings." }
                        "control"      { Start-Process "control.exe" | Out-Null; $msg = "Opening Control Panel." }
                        "taskmgr"      { Start-Process "taskmgr.exe" | Out-Null; $msg = "Opening Task Manager." }
                        "cmd"          { Start-Process "cmd.exe" | Out-Null; $msg = "Opening Command Prompt." }
                        "powershell"   { Start-Process "powershell.exe" | Out-Null; $msg = "Opening PowerShell." }
                        "camera"       { Start-Process "microsoft.windows.camera:" | Out-Null; $msg = "Opening Camera." }
                        "clock"        { Start-Process "ms-clock:" | Out-Null; $msg = "Opening Clock." }
                        "mail"         { Start-Process "outlookmail:" | Out-Null; $msg = "Opening Mail." }
                        "phonelink"    { Start-Process "ms-phone:" | Out-Null; $msg = "Opening Phone Link." }
                        "wordpad"      { Start-Process "write.exe" | Out-Null; $msg = "Opening WordPad." }
                        "snippingtool" { Start-Process "SnippingTool.exe" | Out-Null; $msg = "Opening Snipping Tool." }
                        default        { Send-Json $Response @{ ok = $false; error = "App not in allowlist: $app" } 400; $msg = $null }
                    }
                    if ($msg) {
                        Send-Json $Response @{ ok = $true; message = $msg }
                    }
                }

                "open_map" {
                    $mode = if ($body.mode) { "$($body.mode)".ToLowerInvariant().Trim() } else { "search" }
                    $query = if ($body.query) { "$($body.query)".Trim() } else { "" }
                    if ($mode -notin @("gps", "route", "search", "satellite", "dark", "track", "stop_track", "speed", "roads")) { $mode = "search" }
                    if (($mode -eq "route" -or $mode -eq "search") -and [string]::IsNullOrWhiteSpace($query)) {
                        Send-Json $Response @{ ok = $false; error = "Please specify a destination or place name for the map." } 400
                        break
                    }
                    $msg = switch ($mode) {
                        "gps"        { "Activating tactical GPS map. Acquiring your live coordinates." }
                        "route"      { "Opening in-built navigation map. Calculating route to $query." }
                        "satellite"  { "Switching tactical map to Satellite View." }
                        "dark"       { "Switching tactical map back to Dark Map View." }
                        "track"      { "Starting continuous live GPS tracking and speedometer HUD." }
                        "stop_track" { "Stopping live GPS tracking." }
                        "speed"      { "Checking your live GPS speed and compass heading." }
                        "roads"      { "Toggling road and transit network overlay." }
                        default      { "Opening in-built tactical map for $query." }
                    }
                    Send-Json $Response @{
                        ok = $true
                        action = "OPEN_MAP"
                        mode = $mode
                        query = $query
                        message = $msg
                    }
                }

                "call_number" {
                    $rawNumber = "$($body.number)".Trim()
                    $via = if ($body.via) { "$($body.via)".ToLowerInvariant() } else { "tel" }
                    $clean = $rawNumber -replace "[^0-9\+\-\(\)\s]", ""
                    $digitsOnly = $clean -replace "[^0-9]", ""
                    if ($digitsOnly.Length -lt 3 -or $digitsOnly.Length -gt 16) {
                        Send-Json $Response @{ ok = $false; error = "Please enter a valid phone number (3 to 16 digits)." } 400
                        break
                    }
                    if ($via -eq "whatsapp") {
                        Open-UrlInBrowser "https://wa.me/$digitsOnly"
                        Send-Json $Response @{ ok = $true; message = "Opening WhatsApp to call/message $clean." }
                    } else {
                        $telTarget = ($clean -replace "\s+", "")
                        Start-Process "tel:$telTarget" | Out-Null
                        Send-Json $Response @{ ok = $true; message = "Launching your computer's dialer (Phone Link / default calling app) for $clean." }
                    }
                }

                default {
                    Send-Json $Response @{ ok = $false; error = "Unknown action: $action" } 400
                }
            }
            continue
        }

        Send-Json $Response @{ ok = $false; error = "Endpoint not found" } 404
    } catch {
        try {
            Send-Json $Response @{ ok = $false; error = $_.Exception.Message } 500
        } catch {}
    }
}

Stop-TtsService
try { $Listener.Stop(); $Listener.Close() } catch {}
Write-Host "J.A.R.V.I.S. server stopped." -ForegroundColor Yellow
