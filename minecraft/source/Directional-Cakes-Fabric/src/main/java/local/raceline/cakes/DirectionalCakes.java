package local.raceline.cakes;

import local.raceline.cakes.mixin.CakeBlockInvoker;
import net.fabricmc.api.ModInitializer;
import net.fabricmc.fabric.api.event.player.UseBlockCallback;
import net.minecraft.block.AbstractBlock;
import net.minecraft.block.Block;
import net.minecraft.block.BlockState;
import net.minecraft.block.Blocks;
import net.minecraft.block.CakeBlock;
import net.minecraft.item.Items;
import net.minecraft.registry.Registries;
import net.minecraft.registry.Registry;
import net.minecraft.registry.RegistryKey;
import net.minecraft.registry.RegistryKeys;
import net.minecraft.util.ActionResult;
import net.minecraft.util.Hand;
import net.minecraft.util.Identifier;
import net.minecraft.util.math.Direction;

public final class DirectionalCakes implements ModInitializer {
    @Override
    public void onInitialize() {
        var key = RegistryKey.of(RegistryKeys.BLOCK, Identifier.of("directional_cakes", "cake"));
        var cake = Registry.register(Registries.BLOCK, key,
                new DirectionalCakeBlock(AbstractBlock.Settings.copy(Blocks.CAKE).registryKey(key)));

        UseBlockCallback.EVENT.register((player, world, hand, hit) -> {
            if (player.isSpectator() || !player.getAbilities().allowModifyWorld) return ActionResult.PASS;
            var pos = hit.getBlockPos();
            var state = world.getBlockState(pos);
            boolean vanilla = state.isOf(Blocks.CAKE);
            if (!vanilla && !state.isOf(cake)) return ActionResult.PASS;
            int bites = state.get(CakeBlock.BITES);
            var stack = player.getStackInHand(hand);

            if (stack.isOf(Items.STICK) && bites > 0) {
                Direction facing = vanilla ? Direction.WEST : state.get(DirectionalCakeBlock.FACING);
                Direction next = player.isSneaking() ? facing.rotateYCounterclockwise() : facing.rotateYClockwise();
                if (!world.isClient) {
                    world.setBlockState(pos, cake.getDefaultState().with(CakeBlock.BITES, bites)
                            .with(DirectionalCakeBlock.FACING, next), Block.NOTIFY_ALL);
                }
                return ActionResult.SUCCESS;
            }

            if (hand != Hand.MAIN_HAND || !stack.isEmpty() || player.isSneaking()) return ActionResult.PASS;
            if (!player.isCreative() && !player.canConsume(false)) return ActionResult.PASS;
            if (world.isClient) return ActionResult.SUCCESS;

            Direction side = hit.getSide().getAxis().isHorizontal()
                    ? hit.getSide() : player.getHorizontalFacing().getOpposite();
            Direction facing = bites == 0 ? side : vanilla ? Direction.WEST : state.get(DirectionalCakeBlock.FACING);
            BlockState cut = cake.getDefaultState().with(CakeBlock.BITES, bites)
                    .with(DirectionalCakeBlock.FACING, facing);
            if (!player.isCreative()) return CakeBlockInvoker.directionalCakesEat(world, pos, cut, player);
            if (bites == 6) world.removeBlock(pos, false);
            else world.setBlockState(pos, cut.with(CakeBlock.BITES, bites + 1), Block.NOTIFY_ALL);
            return ActionResult.SUCCESS;
        });
    }
}
