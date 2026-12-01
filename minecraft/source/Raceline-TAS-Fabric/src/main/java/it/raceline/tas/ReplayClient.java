package it.raceline.tas;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;
import net.fabricmc.fabric.api.client.keybinding.v1.KeyBindingHelper;
import net.fabricmc.fabric.api.client.rendering.v1.HudLayerRegistrationCallback;
import net.fabricmc.fabric.api.client.rendering.v1.IdentifiedLayer;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.DrawContext;
import net.minecraft.client.option.KeyBinding;
import net.minecraft.client.world.ClientWorld;
import net.minecraft.entity.vehicle.AbstractBoatEntity;
import net.minecraft.text.Text;
import net.minecraft.util.Identifier;
import org.lwjgl.glfw.GLFW;

public final class ReplayClient implements ClientModInitializer {
    private static final String[] ACTIONS = {"W", "WA", "WD", "", "A", "D", "S", "SA", "SD", "WS", "WSA", "WSD"};
    private static final Path DIRECTORY = FabricLoader.getInstance().getConfigDir().resolve("raceline");
    private static AbstractBoatEntity boat;
    private static int[] inputs;
    private static int cursor;
    private static int pendingAction = -1;
    private static StringBuilder log;
    private static CorkscrewTimer timer;
    private static ClientWorld timerWorld;
    private static String timerLabel;

    @Override
    public void onInitializeClient() {
        KeyBinding toggle = KeyBindingHelper.registerKeyBinding(
            new KeyBinding("key.raceline_tas.toggle", GLFW.GLFW_KEY_F8, "key.categories.raceline_tas")
        );
        HudLayerRegistrationCallback.EVENT.register(layers -> layers.attachLayerBefore(
            IdentifiedLayer.CHAT, Identifier.of("raceline_tas", "timer"),
            (context, tickCounter) -> renderTimer(context)
        ));
        ClientTickEvents.START_CLIENT_TICK.register(client -> {
            if (timerWorld != client.world) {
                timer = null;
                timerWorld = null;
                timerLabel = null;
            }
            if (boat != null && (driver(client) != boat || (client.currentScreen != null && !client.isPaused()))) {
                stop(client, "TAS interrupted");
            }
            while (toggle.wasPressed()) {
                if (boat != null) {
                    stop(client, "TAS stopped");
                } else if (client.currentScreen == null && client.player != null) {
                    start(client);
                }
            }
        });
    }

    private static AbstractBoatEntity driver(MinecraftClient client) {
        if (client.getServer() == null || client.player == null) return null;
        if (client.player.getVehicle() instanceof AbstractBoatEntity vehicle
                && vehicle.getControllingPassenger() == client.player) return vehicle;
        return null;
    }

    private static void start(MinecraftClient client) {
        AbstractBoatEntity vehicle = driver(client);
        if (vehicle == null) {
            message(client, "TAS: take the driver’s seat in a boat in singleplayer.");
            return;
        }
        Path file = DIRECTORY.resolve("replay.tas");
        try {
            Files.createDirectories(DIRECTORY);
            if (Files.size(file) > 100_000) throw new IOException("File is too large.");
            String data = Files.readString(file).strip();
            if (data.isEmpty()) throw new IOException("File is empty.");
            String[] tokens = data.split("\\s+");
            if (tokens.length > 20_000) throw new IOException("Maximum 20,000 ticks.");
            int[] parsed = new int[tokens.length];
            for (int i = 0; i < parsed.length; i++) {
                if (!tokens[i].matches("[0-9]|1[01]")) {
                    throw new IOException("Invalid input at tick " + (i + 1) + ".");
                }
                parsed[i] = Integer.parseInt(tokens[i]);
            }
            inputs = parsed;
            cursor = 0;
            pendingAction = -1;
            log = new StringBuilder("tick,input,x,y,z,yaw,vx,vy,vz\n");
            record(vehicle, "");
            boat = vehicle;
            timerWorld = client.world;
            timer = CorkscrewTimer.atSpawn(vehicle.getX(), vehicle.getZ())
                ? new CorkscrewTimer(vehicle.getX(), vehicle.getZ()) : null;
            timerLabel = timer == null ? null : "Corkscrew · Waiting for start";
            message(client, "TAS started · " + inputs.length + " ticks");
        } catch (IOException error) {
            message(client, "TAS: " + error.getMessage() + " · file: config/raceline/replay.tas");
        }
    }

    public static void beforePaddles(AbstractBoatEntity vehicle) {
        if (vehicle != boat || driver(MinecraftClient.getInstance()) != vehicle) return;
        pendingAction = inputs[cursor++];
        String keys = ACTIONS[pendingAction];
        vehicle.setInputs(keys.contains("A"), keys.contains("D"), keys.contains("W"), keys.contains("S"));
    }

    public static void afterTick(AbstractBoatEntity vehicle) {
        if (vehicle != boat || pendingAction < 0) return;
        record(vehicle, ACTIONS[pendingAction]);
        pendingAction = -1;
        updateTimer(vehicle);
        if (cursor == inputs.length) stop(MinecraftClient.getInstance(), "TAS complete");
    }

    private static void updateTimer(AbstractBoatEntity vehicle) {
        if (timer == null || timer.finished()) return;
        if (timer.sample(cursor, vehicle.getX(), vehicle.getZ())) {
            timerLabel = "Corkscrew finish · " + timer.time(cursor);
            message(MinecraftClient.getInstance(), timerLabel);
        } else if (timer.started()) {
            timerLabel = "Corkscrew · " + timer.time(cursor);
        }
    }

    private static void renderTimer(DrawContext context) {
        MinecraftClient client = MinecraftClient.getInstance();
        if (timerLabel == null || client.world == null || client.world != timerWorld) return;
        int center = context.getScaledWindowWidth() / 2;
        int halfWidth = (client.textRenderer.getWidth(timerLabel) + 13) / 2;
        context.fill(center - halfWidth, 24, center + halfWidth, 42, 0xB010141A);
        context.drawCenteredTextWithShadow(client.textRenderer, timerLabel, center, 29,
            timer.finished() ? 0x90FFAC : 0xFFFFFF);
    }

    private static void record(AbstractBoatEntity vehicle, String keys) {
        var velocity = vehicle.getVelocity();
        log.append(cursor).append(',').append(keys).append(',')
            .append(vehicle.getX()).append(',').append(vehicle.getY()).append(',').append(vehicle.getZ())
            .append(',').append(vehicle.getYaw()).append(',').append(velocity.x)
            .append(',').append(velocity.y).append(',').append(velocity.z).append('\n');
    }

    private static void stop(MinecraftClient client, String reason) {
        boat.setInputs(false, false, false, false);
        boat = null;
        if (timer != null && !timer.finished()) {
            timerLabel = timer.started() ? "Corkscrew stopped · " + timer.time(cursor) : null;
        }
        pendingAction = -1;
        try {
            Files.writeString(DIRECTORY.resolve("ultimo-replay.csv"), log);
            message(client, reason + " · " + cursor + " ticks · CSV saved");
        } catch (IOException error) {
            message(client, reason + " · CSV error: " + error.getMessage());
        }
    }

    private static void message(MinecraftClient client, String text) {
        if (client.player != null) client.player.sendMessage(Text.literal(text), false);
    }
}
