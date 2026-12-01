package it.raceline.tas.mixin;

import it.raceline.tas.ReplayClient;

import net.minecraft.entity.vehicle.AbstractBoatEntity;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(AbstractBoatEntity.class)
abstract class BoatMixin {
    @Inject(method = "updatePaddles", at = @At("HEAD"))
    private void raceline$beforePaddles(CallbackInfo ci) {
        ReplayClient.beforePaddles((AbstractBoatEntity) (Object) this);
    }

    @Inject(method = "tick", at = @At("TAIL"))
    private void raceline$afterTick(CallbackInfo ci) {
        ReplayClient.afterTick((AbstractBoatEntity) (Object) this);
    }
}
