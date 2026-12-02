# Builds Jarvis.apk without Gradle: aapt2 -> javac -> d8 -> zipalign -> apksigner.
# The UI comes from ..\jarvis-os\index.html (single source of truth).
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$tc   = Join-Path $root '..\toolchain'
$bt   = "$tc\build-tools\android-11"
$jar  = "$tc\platform\android-11\android.jar"
$env:JAVA_HOME = (Get-ChildItem "$tc\jdk" -Directory)[0].FullName
$env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
function Check($what) { if ($LASTEXITCODE) { throw "$what failed ($LASTEXITCODE)" } }

$out = "$root\build"
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory "$out\classes", "$out\assets\jarvis", "$out\lib" | Out-Null
Copy-Item "$root\..\jarvis-os\index.html" "$out\assets\jarvis\index.html"
Copy-Item "$root\assets\oww" "$out\assets\oww" -Recurse   # "Hey Jarvis" detector models (openWakeWord)
Copy-Item "$root\jniLibs\*" "$out\lib" -Recurse   # native libs (Vosk, JNA) go to lib/<abi>/ in the APK
$libs = (Get-ChildItem "$root\libs" -Filter *.jar).FullName

# assets are added with jar below: aapt2 -A on Windows stores them with backslashes, which Android can't find
& "$bt\aapt2.exe" link -o "$out\base.apk" -I $jar --manifest "$root\AndroidManifest.xml"; Check 'aapt2'
$ErrorActionPreference = 'Continue' # javac prints notes (deprecated API) on stderr; the exit code is what counts
javac -nowarn -source 1.8 -target 1.8 -bootclasspath $jar -cp ($libs -join ';') -d "$out\classes" (Get-ChildItem "$root\src" -Recurse -Filter *.java).FullName 2>&1 | Out-Host; Check 'javac'
$ErrorActionPreference = 'Stop'
# d8.bat passes -Djava.ext.dirs, which Java 9+ rejects silently, so call d8.jar directly
java -cp "$bt\lib\d8.jar" com.android.tools.r8.D8 --min-api 28 --lib $jar --output $out (Get-ChildItem "$out\classes" -Recurse -Filter *.class).FullName $libs; Check 'd8'

Push-Location $out
$so = (Get-ChildItem lib -Recurse -File | ForEach-Object { 'lib/' + $_.Directory.Name + '/' + $_.Name })
$models = (Get-ChildItem assets\oww -File | ForEach-Object { 'assets/oww/' + $_.Name })
jar -u -M -f base.apk classes.dex assets/jarvis/index.html $models $so; Check 'jar'
Pop-Location
& "$bt\zipalign.exe" -f -p 4 "$out\base.apk" "$out\aligned.apk"; Check 'zipalign'

# Local signing key. Keep this file: updates must be signed with the same key.
$ks = "$root\jarvis.keystore"
if (-not (Test-Path $ks)) {
  $ErrorActionPreference = 'Continue' # keytool writes progress to stderr
  keytool -genkeypair -keystore $ks -alias jarvis -keyalg RSA -keysize 2048 -validity 10000 -storepass android -keypass android -dname "CN=Jarvis" 2>$null; Check 'keytool'
  $ErrorActionPreference = 'Stop'
}
& "$bt\apksigner.bat" sign --ks $ks --ks-pass pass:android --out "$root\Jarvis.apk" "$out\aligned.apk"; Check 'apksigner'
& "$bt\apksigner.bat" verify "$root\Jarvis.apk"; Check 'verify'
"OK: $root\Jarvis.apk ({0:N0} KB)" -f ((Get-Item "$root\Jarvis.apk").Length / 1KB)
