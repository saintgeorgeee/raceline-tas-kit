package local.raceline.cakes;

import net.minecraft.block.Block;
import net.minecraft.block.BlockState;
import net.minecraft.block.CakeBlock;
import net.minecraft.block.ShapeContext;
import net.minecraft.item.ItemStack;
import net.minecraft.item.Items;
import net.minecraft.state.StateManager;
import net.minecraft.state.property.EnumProperty;
import net.minecraft.state.property.Properties;
import net.minecraft.util.BlockMirror;
import net.minecraft.util.BlockRotation;
import net.minecraft.util.math.BlockPos;
import net.minecraft.util.math.Direction;
import net.minecraft.util.shape.VoxelShape;
import net.minecraft.world.BlockView;
import net.minecraft.world.WorldView;

final class DirectionalCakeBlock extends CakeBlock {
    static final EnumProperty<Direction> FACING = Properties.HORIZONTAL_FACING;
    private static final VoxelShape[][] SHAPES = new VoxelShape[4][7];

    static {
        for (int bites = 0; bites <= 6; bites++) {
            int cut = 1 + 2 * bites;
            SHAPES[Direction.WEST.getHorizontalQuarterTurns()][bites] = createCuboidShape(cut, 0, 1, 15, 8, 15);
            SHAPES[Direction.NORTH.getHorizontalQuarterTurns()][bites] = createCuboidShape(1, 0, cut, 15, 8, 15);
            SHAPES[Direction.EAST.getHorizontalQuarterTurns()][bites] = createCuboidShape(1, 0, 1, 16 - cut, 8, 15);
            SHAPES[Direction.SOUTH.getHorizontalQuarterTurns()][bites] = createCuboidShape(1, 0, 1, 15, 8, 16 - cut);
        }
    }

    DirectionalCakeBlock(Settings settings) {
        super(settings);
        setDefaultState(getDefaultState().with(FACING, Direction.WEST));
    }

    @Override
    protected void appendProperties(StateManager.Builder<Block, BlockState> builder) {
        super.appendProperties(builder);
        builder.add(FACING);
    }

    @Override
    protected VoxelShape getOutlineShape(BlockState state, BlockView world, BlockPos pos, ShapeContext context) {
        return SHAPES[state.get(FACING).getHorizontalQuarterTurns()][state.get(BITES)];
    }

    @Override
    protected VoxelShape getCollisionShape(BlockState state, BlockView world, BlockPos pos, ShapeContext context) {
        return getOutlineShape(state, world, pos, context);
    }

    @Override
    protected ItemStack getPickStack(WorldView world, BlockPos pos, BlockState state, boolean includeData) {
        return new ItemStack(Items.CAKE);
    }

    @Override
    protected BlockState rotate(BlockState state, BlockRotation rotation) {
        return state.with(FACING, rotation.rotate(state.get(FACING)));
    }

    @Override
    protected BlockState mirror(BlockState state, BlockMirror mirror) {
        return rotate(state, mirror.getRotation(state.get(FACING)));
    }
}
