import sys, segno
qr = segno.make(sys.argv[1], version=int(sys.argv[2]), error='m', mode='byte',
                mask=int(sys.argv[3]), boost_error=False)
for row in qr.matrix:
    sys.stdout.write(''.join('1' if x else '0' for x in row))
    sys.stdout.write("\n")
