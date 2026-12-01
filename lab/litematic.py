"""Decode a single-region Litematic into the optimizer's two-layer map."""
import argparse
import gzip
import io
import struct


def read_nbt(raw):
    stream = io.BytesIO(raw)

    def number(fmt):
        return struct.unpack('>' + fmt, stream.read(struct.calcsize(fmt)))[0]

    def string():
        return stream.read(number('H')).decode()

    def value(tag):
        if tag in (1, 2, 3, 4, 5, 6):
            return number('bhiqfd'[tag - 1])
        if tag == 7:
            return stream.read(number('i'))
        if tag == 8:
            return string()
        if tag == 9:
            item = number('B')
            return [value(item) for _ in range(number('i'))]
        if tag == 10:
            compound = {}
            while (item := number('B')):
                name = string()
                compound[name] = value(item)
            return compound
        if tag in (11, 12):
            return [number('i' if tag == 11 else 'Q') for _ in range(number('i'))]
        raise ValueError(f'Unknown NBT tag {tag}')

    if number('B') != 10:
        raise ValueError('Expected an NBT compound')
    string()
    return value(10)


def decode(path):
    with gzip.open(path, 'rb') as file:
        limit = 16 * 1024 * 1024
        raw = file.read(limit + 1)
        if len(raw) > limit:
            raise ValueError('Schema decompresso troppo grande.')
        data = read_nbt(raw)
    region, = data['Regions'].values()
    size = region['Size']
    position = region['Position']
    width, height, depth = (abs(size[axis]) for axis in 'xyz')
    origin = tuple(position[axis] + min(0, size[axis] + 1) for axis in 'xyz')
    palette = [item['Name'] for item in region['BlockStatePalette']]
    bits = max(2, (len(palette) - 1).bit_length())
    words = region['BlockStates']

    def block(x, y, z):
        offset = ((y * depth + z) * width + x) * bits
        word, shift = divmod(offset, 64)
        index = words[word] >> shift
        if shift + bits > 64:
            index |= words[word + 1] << (64 - shift)
        return palette[index & ((1 << bits) - 1)]

    return origin, (width, height, depth), block, palette


def map_text(path):
    """Convert one two-level region to the optimizer's text format."""
    (x, _, z), (width, height, depth), block, _ = decode(path)
    if height != 2 or not (0 < width <= 400 and 0 < depth <= 400):
        raise ValueError('Serve una regione unica con due livelli e lato massimo di 400 blocchi.')
    ice = {'minecraft:blue_ice': 'B', 'minecraft:packed_ice': 'I', 'minecraft:ice': 'I'}
    empty = {'minecraft:air', 'minecraft:cave_air', 'minecraft:void_air',
             'minecraft:structure_void', 'minecraft:bubble_column'}
    floor = [''.join(ice.get(block(i, 0, j), '.') for i in range(width)) for j in range(depth)]
    walls = [''.join('.' if block(i, 1, j) in empty else '#' for i in range(width)) for j in range(depth)]
    return '\n'.join([f'{x} {z} {width} {depth}', *floor, *walls]) + '\n'


def scene_colors(path):
    """Approximate block colors for the visual layer only."""
    _, (width, height, depth), block, _ = decode(path)
    if height != 2 or not (0 < width <= 400 and 0 < depth <= 400):
        raise ValueError('Dimensioni non supportate per la vista 3D.')
    colors = {
        'blue_ice': '5caee4', 'packed_ice': 'a0d9f0', 'ice': 'a6d8ea',
        'water': None, 'air': None, 'structure_void': None, 'bubble_column': None,
        'packed_mud': '8e6b53', 'mud': '48414b', 'brown_mushroom_block': 'ad876f',
        'ochre_froglight': 'f4d994', 'spruce_wood': '664827',
        'iron_block': 'c7cbce', 'gold_block': 'ecd44e', 'ladder': 'a48250',
        'mangrove_planks': '833c35', 'mangrove_stairs': '833c35',
        'dark_oak_planks': '654735', 'smooth_sandstone_slab': 'd9c994',
        'waxed_weathered_copper': '489f87', 'waxed_copper_block': 'c37055',
    }
    dyes = {'light_blue': '65b3dc', 'white': 'f3f0e0', 'red': 'a53933',
            'blue': '475db1', 'cyan': '4c99a4', 'lime': '88ad38', 'green': '426432',
            'yellow': 'f3ce47', 'black': '30333a', 'pink': 'da8caa'}

    def lookup(name):
        name = name.split(':', 1)[-1]
        if name in colors:
            return colors[name]
        return next((rgb for dye, rgb in dyes.items() if name.startswith(dye + '_')), '8d7969')

    scene = {'materials': {}}
    for layer, key in enumerate(('floor', 'upper')):
        scene[key] = []
        for z in range(depth):
            for x in range(width):
                name = block(x, layer, z).split(':', 1)[-1]
                color = lookup(name)
                scene[key].append(color)
                if color:
                    scene['materials'].setdefault(color, name)
    return scene


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('litematic')
    parser.add_argument('output')
    args = parser.parse_args()
    with open(args.output, 'w') as file:
        file.write(map_text(args.litematic))


if __name__ == '__main__':
    main()
