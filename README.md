# Jarvis en un Echo Show 5

Un Echo Show 5 (2.ª generación, 2021, nombre interno **cronos**) liberado de Amazon. Ahora corre LineageOS 18.1 (Android 11) y una app propia, **Jarvis**, que es la pantalla de inicio. Jarvis tiene ojos animados, escucha y habla en español sin conexión, y usa la cámara para mirar a quien tiene enfrente.

![Jarvis en el Echo](jarvis-os/echo-screen.png)

## Qué hay en este repo

| Carpeta | Qué es |
|---|---|
| `jarvis-os/index.html` | Toda la interfaz y la lógica de Jarvis: ojos, comandos de voz, tarjetas y pruebas. Se abre también en el navegador de la PC (sin micrófono ni cámara) para probarla. |
| `jarvis-app/` | La app Android (`com.jarvis.os`). Es una WebView que carga `index.html` y le agrega voz (Vosk), voz hablada (Android TTS), cámara, volumen, brillo, música y ubicación. |
| `jarvis-app/build.ps1` | Compila el APK sin Gradle: aapt2 → javac → d8 → zipalign → apksigner. |
| `tools/echo-eval.ps1` | Ejecuta JavaScript dentro de Jarvis en el Echo por USB, para probar sin hablarle. |

No están en el repo (se quedan en la PC):
- el respaldo original del Echo;
- los zips de LineageOS y GApps;
- los archivos del exploit;
- el SDK;
- adb;
- la llave de firma del APK.

## Cómo se liberó el Echo

> ⚠️ El Echo Show 5 2.ª gen. no tiene modo de rescate por USB. Un paso mal hecho lo deja inservible para siempre.

1. **Revisar el LK.** El exploit amonet-cronos (foros de XDA) v2.0.2 (`fastbrick`) lee la versión del bootloader (LK) antes del punto sin retorno.
   - Un LK de 2024 (`44072a3-20240709`) **no** está parchado.
   - Un LK de 2026 sí lo está. En ese caso no se sigue.
2. **Correr el exploit.** Se escribe `YES` y el Echo arranca en TWRP.
3. **Respaldar todo** desde TWRP (boot, system y data), verificar el respaldo con SHA256 y sacarlo del Echo.
4. **Instalar LineageOS 18.1 cronos.** Con `adb push` y `twrp install`. `adb sideload` se cuelga por USB en este equipo. Luego se formatea data y se reinicia. Usar el USB trasero de la PC: el frontal cortaba las transferencias grandes.
5. **GApps (opcional):** MindTheGapps 11 (arm) instalado encima, sin borrar datos.

## Ajustes del sistema (por adb)

```sh
# Jarvis como mock-location (el Echo no tiene GPS) y para volver al frente desde otras apps
appops set com.jarvis.os android:mock_location allow
appops set com.jarvis.os SYSTEM_ALERT_WINDOW allow
# menos apps guardadas en memoria (1 GB de RAM)
device_config put activity_manager max_cached_processes 10
# apps de Google que no necesitan correr en segundo plano
cmd appops set com.google.android.googlequicksearchbox RUN_ANY_IN_BACKGROUND ignore
cmd appops set com.google.android.apps.maps RUN_ANY_IN_BACKGROUND ignore
# zona horaria, sin bloqueo de pantalla, pantalla siempre encendida, animaciones más cortas
service call alarm 3 s16 America/Lima
settings put global window_animation_scale 0.5
```

**Botón de privacidad.** El botón de arriba del Echo corta la cámara y el micrófono por hardware.
- Con la privacidad activada, el driver de la cámara se cae al abrirla.
- Después de desactivarla hay que reiniciar el Echo.
- LineageOS usa ese botón como botón de encendido.

## Lo que hace Jarvis

Se dice «**Hey Jarvis**», se espera un tono suave y se habla normal, en español. «Hey Jarvis» lo detecta un modelo pequeño de [openWakeWord](https://github.com/dscripka/openWakeWord) (ONNX Runtime, sin internet; modelos CC BY-NC-SA 4.0, uso personal). Lo que dices después lo transcribe el reconocedor de Google; sin internet, Vosk.

- **Reloj:** temporizadores, alarmas («despiértame a las siete y media») y recordatorios («recuérdame sacar la basura a las ocho de la noche»).
- **Clima:** Open-Meteo, con «mi ciudad es…».
- **Rutas:**
  - «cuánto me demoro hasta…» o «de X a Y»;
  - se calculan con Photon y OSRM desde la casa guardada en el Echo, y luego se abre Google Maps con el tráfico.
- **Música y sonido:**
  - pausa, siguiente, anterior y reanudar;
  - «pon música de X» abre los resultados en Spotify. Spotify solo deja que el asistente de Google inicie una búsqueda.
  - volumen y brillo por voz.
- **Saber:**
  - Wikipedia en español: «quién fue…», «qué es…»;
  - cálculos dichos en voz: «el quince por ciento de doscientos»;
  - la fecha.
- **Memoria:** «recuerda que mis llaves están en el cajón» y luego «¿dónde están mis llaves?».
- **Rutinas:**
  - «buenos días»: hora, clima, agenda y pendientes;
  - «buenas noches»: avisa la alarma y apaga la pantalla.
- **Juegos:** moneda, dados, número al azar, piedra-papel-tijera y chistes.
- **Tareas y apps:** lista de tareas, «abre WhatsApp», modo concentración.
- **Caras:**
  - 10 gestos: ^ ^, corazones, > <, guiño, estrellas, decidido, espirales, X X, T T con lágrimas y enojado;
  - salen según lo que dices o pasa, al tocarle la cara, o con «pon cara de…» y «muéstrame tus caras».
- **Cámara:**
  - los ojos siguen a la persona que tienen enfrente, con `android.media.FaceDetector` sobre Camera2 a 15 fps;
  - la imagen nunca se guarda ni se envía;
  - si no hay nadie por 5 minutos, la pantalla se duerme.

«**Jarvis, qué puedes hacer**» muestra una tarjeta con ejemplos de todo.

### Voz
- **Escuchar:** [Vosk](https://alphacephei.com/vosk/) 0.3.47 con `vosk-model-small-es-0.42`, sin conexión. El modelo (~40 MB) no está en el repo; va en `/sdcard/Android/data/com.jarvis.os/files/model-es` en el Echo.
- **Hablar:** el primer motor de TTS instalado (hoy Google TTS).

## Compilar e instalar

`build.ps1` busca las herramientas en `..\toolchain`:
- `jdk\<Temurin 17>`
- `build-tools\android-11` (build-tools 30.0.3)
- `platform\android-11\android.jar` (android-30)

```powershell
.\jarvis-app\build.ps1
.\platform-tools\adb.exe install -r .\jarvis-app\Jarvis.apk
```

`build.ps1` crea `jarvis.keystore` si no existe. Guárdalo: las actualizaciones tienen que firmarse con la misma llave.

Notas:
- Java 8 sin lambdas: no hay desugaring.
- `d8.bat` no funciona con Java 17, por eso se llama a `d8.jar` directo.
- Los assets se agregan con `jar`, porque `aapt2 -A` en Windows guarda las rutas con `\`.

### Probar
- **En la PC:** abrir `jarvis-os/index.html` en el navegador y presionar `D` para abrir el panel de pruebas. Las pruebas internas (`selfTest`) corren al cargar la página y solo escriben en la consola si algo falla.
- **En el Echo:**
  ```powershell
  .\tools\echo-eval.ps1 -Js "interpret('cuanto es veinticinco por cuatro').reply"
  ```

## Privacidad
- La dirección de casa, la ciudad, las tareas y la memoria se guardan solo en el Echo (localStorage).
- Las claves de API nunca van en `index.html`: irían en un proxy propio (`BRAIN_PROXY_URL`).

## Ideas pendientes
- Cerebro con Claude, con la clave en un proxy y nunca en la página.
- Que Jarvis lea en voz alta los WhatsApp que llegan (requiere acceso a notificaciones).
- Una voz masculina con acento latino.
- Luces de Home Assistant, cuando haya un foco inteligente.
