execute unless entity @s[type=minecraft:player] run return 0
execute unless loaded -25 33 -3452 run return run tellraw @s {"text":"Teleport to the start first.","color":"yellow"}
ride @s dismount
execute positioned -24.508 33 -3451.108 run kill @e[type=minecraft:acacia_boat,tag=cake_slalom_tas,distance=..12]
tp @s -24.508 33 -3451.108 0 0
summon minecraft:acacia_boat -24.508 33 -3451.108 {Rotation:[0.0f,0.0f],Tags:["cake_slalom_tas"]}
execute positioned -24.508 33 -3451.108 run ride @s mount @e[type=minecraft:acacia_boat,tag=cake_slalom_tas,distance=..1,limit=1,sort=nearest]
tellraw @s {"text":"Cake Slalom TAS ready. Press F8.","color":"aqua"}
