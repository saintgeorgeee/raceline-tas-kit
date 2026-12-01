# Raceline TAS Kit

Raceline Lab searches for tick-by-tick boat inputs on Minecraft ice tracks. This kit includes the working Lab with its 3D BoatCam, selected replays, and a Fabric player for local Minecraft testing.

## Open Raceline Lab

On macOS, install Python 3.12–3.14 and the Xcode Command Line Tools (`xcode-select --install`). Open **Start Raceline Lab.command** or run `./"Start Raceline Lab.command"` in Terminal. The first launch installs the pinned numerical solver in a local virtual environment. Leave Terminal running while using the browser.

On Linux, use a C++17 compiler available as `c++`, a browser, and Python 3.12–3.14:

```sh
cd lab
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-controllo.txt
.venv/bin/python lab.py
```

The current interface is in Italian. The main controls are **Guarda replay** (play replay), **Guida tu** (drive with WASD or arrows), **Mostra input** (show inputs), **Avvia ricerca** (start search), and **Scarica TAS** (export inputs). Choose **Insegui** for chase view, **A bordo** for first person, or **Mappa** for the map. In first person, hold Q/E to look sideways or C to look back.

For a fresh five-minute Corkscrew run, start with `./"Start Raceline Lab.command" --raw-corkscrew`. The shipped replay is available to watch from a normal launch. **Importa tracciato** accepts a Lab `.map` or a compatible two-layer `.litematic`, with a matching `.course` file for spawn, checkpoints, and timing. The included course files are examples.

The search uses parallel beam exploration, sector reconstruction, and local input refinement. CasADi provides continuous trajectory proposals, which the Lab converts into discrete inputs and verifies by replaying the complete lap. Results depend on the search budget and the supplied track geometry.

## Included replays

| Track | Time | Replay |
| --- | ---: | --- |
| Corkscrew Tunnel, short route | 1:11.272649 | [Fastest included lap](replays/Corkscrew-1m11.272649.tas) |
| Corkscrew Tunnel, short route | 1:11.421499 | [Five-minute run from scratch](replays/Corkscrew-From-Scratch-1m11.421499.tas) |
| SalmonCircuit | 28.844115 s | [Lab replay](replays/SalmonCircuit-28.844115.tas) |
| Cake Slalom | 29.850 s | [597-tick clip to the oak marker](replays/Cake-Slalom-29.850.tas) |

Corkscrew and SalmonCircuit times are from the Lab. The timer interpolates both line crossings between 20 Hz simulation ticks. The Corkscrew configuration follows the short route and uses the test timing line at Minecraft X = 25804. Course geometry and timer rules can differ from a racing server.

Run `node lab/verify.mjs` to compare the bundled default laps against their native-engine CSVs and check the from-scratch Corkscrew replay. The general Lab models two horizontal layers. Cake Slalom uses its own geometry-aware work in [cake-slalom](cake-slalom/) for partial cakes, honey, and the oak marker.

## Play a TAS in Minecraft

1. Set up **Minecraft Java 1.21.4**, **Java 21**, **Fabric Loader 0.16.10 or later**, and **Fabric API for 1.21.4**. Install [OpenBoatUtils 0.5.1c for 1.21.4](https://modrinth.com/mod/openboatutils/version/USbaCmJR) with default boat settings for the Corkscrew and Cake Slalom setups.
2. Copy the contents of [minecraft/mods](minecraft/mods/) to your instance's `mods` folder. This includes the Raceline TAS player and the Directional Cakes mod used by the Cake Slalom setup. Copy the worlds from [minecraft/saves](minecraft/saves/) into your instance's `saves` folder.
3. Copy [minecraft/config/raceline/replay.tas](minecraft/config/raceline/replay.tas) into your instance's `config/raceline/` directory. It starts with the fastest included Corkscrew lap. To switch replays, copy the desired file to that path as `replay.tas`.
4. In **Corkscrew TAS Test**, run `/function raceline:reset` and press **F8**. In **Cake Slalom TAS Test**, switch to the Cake Slalom input file, run `/tp @s -24.508 33 -3451.108 0 0`, wait for chunks to load, then run `/function cake_slalom:reset` and press **F8**. SalmonCircuit playback requires a separately prepared world.
5. Press **F8** again to stop. The player reads the file each time and writes telemetry to `config/raceline/ultimo-replay.csv`. Corkscrew has a live timer and displays the interpolated result in chat.

The TAS format uses one numeric action per tick. IDs 0–11 are `W`, `WA`, `WD`, no input, `A`, `D`, `S`, `SA`, `SD`, `WS`, `WSA`, `WSD`. The mod source and Gradle build files are in [minecraft/source](minecraft/source/). For comparing telemetry, Corkscrew uses Lab X = −Minecraft Z and Lab Z = Minecraft X.

## Credits

The 3D renderer, BoatCam code, atlas and SalmonCircuit scene come from [IBRonline/play](https://github.com/IBRonline/play/tree/b638105824878260641acdf4441db5ad60564008). Corkscrew's geometry was prepared from the shared track save and block data. OpenBoatUtils is by microwavedram, o7Moon, and its contributors.
